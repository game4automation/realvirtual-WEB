// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { Matrix4, Object3D, Sprite, Vector3, type Texture, type OrthographicCamera, type PerspectiveCamera } from 'three';
import type { RVViewer } from '../rv-viewer';
import type { GizmoHandle } from './rv-gizmo-manager';
import { drawnRobotPoints, robotTools } from './rv-robot-tools-port';
import { PATH_POINT_BUBBLE_PX, PATH_REACH_COLOR, MOTION_TARGET_CENTRE } from './rv-path-colors';
import { createMotionTargetNames } from './rv-robot-point-names';
import { fieldReferenceContext, referenceContextOf } from './rv-reference-context';
import { resolveRobotOrMount } from './rv-robot-mount-resolve';
import { isEffectivelyVisible } from './rv-raycast-manager';
import { worldPerPixelAtDepth } from './rv-screen-space-scale';
import { motionTargetMarkerGrid, motionTargetMarkerOffset, type MotionTargetMarkerGrid } from './rv-motion-target-marker-grid';
import { createLabelTexture, makeLabelCanvas } from './rv-label-sprite';
import { isReleased } from '../rv-release-gate';
import type { RVRobotIK } from './rv-robot-ik';
import type { PathReach, RobotPointTriadsPort } from './rv-robot-tools-types';
import { RobotPointReach } from './rv-robot-point-reach';
import { ikSolverRegistry } from './rv-ik-solver';
import { externalAxisHooks } from './rv-external-axis-link';

interface Visual {
  node: Object3D; path: Object3D; robot: Object3D;
  handles: GizmoHandle[]; roots: Object3D[];
  names: ReturnType<typeof createMotionTargetNames>;
  grid: MotionTargetMarkerGrid; fields: unknown[]; world: Matrix4;
  visible: boolean | undefined; gridVisible: boolean | undefined;
  drawNodes: Object3D[]; pointNodes: Object3D[]; triads?: RobotPointTriadsPort; triadGrid?: boolean;
  reachRobot: RVRobotIK | null; reachWorld: Matrix4; reachFields: unknown[]; reach: PathReach[];
  reachDirty: boolean; checkedRevision: number; solverRevision: number;
}
/** Existing preview's public drawing state, read only to avoid drawing its grid
 * twice. No Private implementation import or change to its lifecycle/API.
 */
interface GridPreview {
  id: string;
  markers?: { node: Object3D; root: Object3D; count: number } | null;
  groupMarkers?: ReadonlyMap<Object3D, { root: Object3D; count: number }>;
}
const noRaycast = (): void => {};
const markOverlay = (root: Object3D): void => {
  root.raycast = noRaycast; root.userData._rvSynthetic = true; root.frustumCulled = false;
  if (root instanceof Sprite) root.material.toneMapped = false;
};
const NO_HANDLES: readonly GizmoHandle[] = [];

/** Owned by the lazy IK visualizer, never a document component or a pick-backend
 * producer. Membership changes on scene/document events; frame() only follows
 * existing nodes and updates changed grid data, without rebuilding idle visuals.
 */
export class MotionTargetMarkers {
  private readonly visuals = new Map<Object3D, Visual>();
  private removed = new WeakSet<Object3D>();
  private readonly origin = new Vector3();
  private readonly centre = new Vector3();
  private preview: GridPreview | undefined;
  private ringTexture: Texture | null = null;
  private readonly reachCheck = new RobotPointReach();
  private reachRevision = 0;
  constructor(private readonly viewer: RVViewer) {}

  private present(node: Object3D): boolean {
    for (let parent: Object3D | null = node; parent; parent = parent.parent) {
      if (this.removed.has(parent)) return false;
      if (parent === this.viewer.scene) return true;
    }
    return false;
  }

  private reference(node: Object3D, component: string, field: string): Object3D | null {
    const registry = this.viewer.registry, ref = node.userData.realvirtual?.[component]?.[field];
    if (!registry || !ref || typeof ref !== 'object' || typeof ref.address !== 'string') return null;
    const authored = fieldReferenceContext(node, component, field) ?? referenceContextOf(node, ref);
    const occurrence = registry.contentRootIdOf(node) ? registry.contentOccurrenceOf(node) : null;
    const context = authored ?? (occurrence !== null ? { occurrence } : undefined);
    const result = registry.readStoredRef(node, ref, { context });
    return result.status === 'resolved' && this.present(result.node) ? result.node : null;
  }

  sync(): void {
    const registry = this.viewer.registry;
    if (!registry) { this.clear(); return; }
    for (const [node, visual] of this.visuals) {
      if (!node.userData.realvirtual?.MotionTarget || !this.present(node)
        || registry.componentOn<{ disposed?: boolean }>(node, 'MotionTarget')?.disposed) this.release(visual);
    }
    registry.forEachNode((_path, node) => {
      const raw = node.userData.realvirtual?.MotionTarget;
      if (!raw || typeof raw !== 'object' || !this.present(node)
        || registry.componentOn<{ disposed?: boolean }>(node, 'MotionTarget')?.disposed) return;
      const group = this.reference(node, 'MotionTarget', 'Group');
      const frame = this.reference(node, 'MotionTarget', 'Frame');
      const kinematics = group && resolveRobotOrMount(registry, group.userData.realvirtual?.MotionGroup?.Kinematics,
        { node: group, component: 'MotionGroup', field: 'Kinematics' });
      const reachRobot = kinematics?.state === 'robot' && this.present(kinematics.robot.node)
        && group?.userData.realvirtual?.MotionGroup?.Kind === 'Robot'
        ? kinematics.robot : null;
      const robot = kinematics?.state === 'robot' ? kinematics.robot.node
        : registry.findInParent<{ node: Object3D }>(node, 'RobotIK')?.node;
      const path = group ?? frame ?? node, robotNode = robot && this.present(robot) ? robot : path;
      let visual = this.visuals.get(node);
      if (!visual) {
        visual = this.build(node, path, robotNode, reachRobot);
        this.visuals.set(node, visual);
      } else {
        if (visual.reachRobot !== reachRobot) { visual.reachRobot = reachRobot; visual.reachDirty = true; }
        visual.path = path; visual.robot = robotNode;
        const entry = drawnRobotPoints.get(visual.handles[0]);
        if (entry) { entry.path = path; entry.robot = robotNode; }
      }
    });
    // Resolved only on a scene/document/plugin event, never in the render loop.
    this.preview = this.visuals.size ? this.viewer.getPlugin?.<GridPreview>('motion-target-grid-preview') : undefined;
    this.frame();
    robotTools.current?.pointMarkers?.syncPaths();
    this.viewer.markRenderDirty?.();
  }

  private remember(node: Object3D, fields: unknown[]): boolean {
    const raw = node.userData.realvirtual?.MotionTarget, pitch = raw?.Pitch;
    let changed = false;
    for (let i = 0; i < 6; i++) {
      const value = i === 0 ? raw?.CountX ?? 1 : i === 1 ? raw?.CountY ?? 1 : i === 2 ? raw?.CountZ ?? 1
        : i === 3 ? pitch?.x ?? 0 : i === 4 ? pitch?.y ?? 0 : pitch?.z ?? 0;
      if (!Object.is(fields[i], value)) { fields[i] = value; changed = true; }
    }
    return changed;
  }

  private build(node: Object3D, path: Object3D, robot: Object3D, reachRobot: RVRobotIK | null): Visual {
    node.updateWorldMatrix(true, false);
    const grid = motionTargetMarkerGrid(node.userData.realvirtual.MotionTarget), handles: GizmoHandle[] = [];
    const drawNodes = [node];
    // Existing sprite shape, one shared white annulus tinted by reach. Unlike a
    // wire sphere it has no projected edges across its empty, unnumbered centre.
    const ringTexture = this.ringTexture ??= createLabelTexture(makeLabelCanvas(64, 64, ctx => {
      ctx.beginPath(); ctx.arc(32, 32, 28, 0, Math.PI * 2);
      ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 6; ctx.stroke();
    }));
    for (let i = 0; i < grid.points; i++) {
      const handle = this.viewer.gizmoManager.create(node, {
        shape: 'sprite', spriteTexture: ringTexture, color: PATH_REACH_COLOR.unknown, opacity: .95, size: i === 0 ? .28 : .14,
        attachToNode: true, excludeFromRaycast: true, resolveAncestors: true,
        depthTest: false, renderOrder: 9998, category: 'robot-paths',
      });
      // Like the robot point drawing, screen-space handles belong directly to
      // the viewer scene. They never remain children of authored content.
      this.viewer.scene.add(handle.root); handle.root.traverse(markOverlay); handles.push(handle);
      if (i > 0) {
        // Read-only grid pose for the existing pointTriads batch; no scene or
        // document membership, NodeId, registry entry, or pick handle.
        const point = new Object3D(); point.userData._rvSynthetic = true;
        point.matrixAutoUpdate = point.matrixWorldAutoUpdate = false; drawNodes.push(point);
      }
    }
    drawnRobotPoints.set(handles[0], { node, path, robot });
    const names = createMotionTargetNames(this.viewer, [node], [handles[0]], 'robot-paths');
    names.sync();
    const visual: Visual = { node, path, robot, handles, roots: handles.map(h => h.root), names, grid,
      fields: [], world: new Matrix4(), visible: undefined, gridVisible: undefined, drawNodes, pointNodes: [node],
      reachRobot, reachWorld: new Matrix4(), reachFields: [], reach: new Array<PathReach>(grid.points).fill('unknown'),
      reachDirty: true, checkedRevision: -1, solverRevision: -1 };
    visual.world.elements.fill(NaN);
    this.remember(node, visual.fields);
    return visual;
  }

  /** Robot definitions, drive limits or external-axis bindings changed. */
  invalidateReach(): void { this.reachRevision++; }

  private updateReach(visual: Visual, moved: boolean): void {
    const raw = visual.node.userData.realvirtual.MotionTarget, robot = visual.reachRobot;
    let dirty = moved || visual.reachDirty || visual.checkedRevision !== this.reachRevision
      || visual.solverRevision !== ikSolverRegistry.registrationRevision;
    for (let i = 0; i < 4; i++) {
      const value = i === 0 ? raw.Frame?.address ?? raw.Frame ?? null : i === 1 ? raw.CoordSystem ?? 'PCS'
        : i === 2 ? raw.Rail ?? null : raw.Configuration ?? 'Auto';
      if (!Object.is(visual.reachFields[i], value)) { visual.reachFields[i] = value; dirty = true; }
    }
    if (robot && !visual.reachWorld.equals(robot.node.matrixWorld)) {
      visual.reachWorld.copy(robot.node.matrixWorld); dirty = true;
    }
    const kinds = robotTools.pointKinds?.(this.viewer);
    const adapted = kinds?.reach(visual.node, 0);
    if (adapted !== undefined) {
      for (let i = 0; i < visual.handles.length; i++) {
        const state = i === 0 ? adapted : kinds!.reach(visual.node, i) ?? 'unknown';
        if (state !== visual.reach[i]) { visual.reach[i] = state; visual.handles[i].update({ color: state === 'reachable' ? MOTION_TARGET_CENTRE : PATH_REACH_COLOR[state] }); }
      }
      return;
    }
    if (!dirty) return;
    // Unframed MCS/WCS/PCS are publication coordinates of the SAME authored
    // world TCP pose (the Private publisher converts that world pose to a frame).
    // Tracking Frame, fixed/automatic Rail and non-Auto branch constraints need
    // deployment/rail mappings we cannot reproduce here: never guess their reach.
    const supported = robot && raw.Frame == null && raw.Rail == null && (raw.Configuration == null || raw.Configuration === 'Auto')
      && (raw.CoordSystem == null || raw.CoordSystem === 'PCS' || raw.CoordSystem === 'MCS' || raw.CoordSystem === 'WCS')
      && !robot.externalAxisDeclared?.() && !externalAxisHooks()?.linkOf(robot);
    for (let i = 0; i < visual.handles.length; i++) {
      const state = supported ? this.reachCheck.check(robot!, visual.drawNodes[i].matrixWorld) : 'unknown';
      if (state !== visual.reach[i]) {
        visual.reach[i] = state; visual.handles[i].update({ color: state === 'reachable' ? MOTION_TARGET_CENTRE : PATH_REACH_COLOR[state] });
      }
    }
    visual.reachDirty = false; visual.checkedRevision = this.reachRevision;
    visual.solverRevision = ikSolverRegistry.registrationRevision;
  }

  private previewDraws(node: Object3D): boolean {
    const preview = this.preview;
    if (!preview || this.viewer.isPluginDisabled(preview.id)) return false;
    const drawing = preview.markers?.node === node ? preview.markers : preview.groupMarkers?.get(node);
    return !!drawing && drawing.count > 0 && isEffectivelyVisible(drawing.root);
  }

  frame(): void {
    if (!this.visuals.size) return;
    const viewer = this.viewer, canvas = viewer.renderer?.domElement;
    const camera = viewer.camera as PerspectiveCamera | OrthographicCamera;
    for (let visual of this.visuals.values()) {
      const node = visual.node;
      if (!node.userData.realvirtual?.MotionTarget || !this.present(node)
        || viewer.registry?.componentOn<{ disposed?: boolean }>(node, 'MotionTarget')?.disposed) { this.release(visual); continue; }
      if (this.remember(node, visual.fields)) {
        const { path, robot, reachRobot } = visual;
        this.release(visual); visual = this.build(node, path, robot, reachRobot); this.visuals.set(node, visual);
      }
      const poseChanged = !visual.world.equals(node.matrixWorld);
      let moved = poseChanged;
      if (moved) visual.world.copy(node.matrixWorld);
      const visible = isEffectivelyVisible(node) && isEffectivelyVisible(visual.path) && isEffectivelyVisible(visual.robot);
      const gridVisible = visible && !this.previewDraws(node);
      this.origin.setFromMatrixPosition(node.matrixWorld);
      for (let i = 0; i < visual.handles.length; i++) {
        const handle = visual.handles[i], root = handle.root;
        if (root !== visual.roots[i] || root.parent !== viewer.scene) {
          viewer.scene.add(root); root.traverse(markOverlay); visual.roots[i] = root; moved = true;
        }
        if (moved) {
          root.position.copy(motionTargetMarkerOffset(node.matrixWorld, visual.grid, i, this.centre).add(this.origin));
          if (i > 0) visual.drawNodes[i].matrixWorld.copy(node.matrixWorld).setPosition(root.position);
        }
        // IK bubbles use max(dotPx, PATH_POINT_BUBBLE_PX), not the old 10 px dot.
        if (canvas) {
          const diameter = PATH_POINT_BUBBLE_PX * (i === 0 ? 1 : .5)
            * worldPerPixelAtDepth(camera, canvas.clientHeight || canvas.height, root.position);
          root.scale.set(diameter, diameter, 1);
        }
        if (i === 0 ? visual.visible !== visible : visual.gridVisible !== gridVisible) handle.setVisible(i === 0 ? visible : gridVisible);
      }
      this.updateReach(visual, poseChanged);
      const triads = visible && (isReleased('robot.pointTriad') || isReleased('path.visual')) ? robotTools.current?.pointTriads : undefined;
      if (triads !== visual.triads || visual.triadGrid !== gridVisible) {
        visual.triads?.remove(visual); visual.triads = triads; visual.triadGrid = gridVisible;
        // The builder owns only the axes/selection ring here; our reach-coloured
        // hollow sprites stay under this owner's visibility and colour writer.
        triads?.add(visual, viewer.scene, gridVisible ? visual.drawNodes : visual.pointNodes,
          NO_HANDLES, NO_HANDLES, 'robot-paths', visible);
      }
      visual.triads?.moved(visual);
      visual.visible = visible; visual.gridVisible = gridVisible;
      visual.names.sync(); visual.names.frame();
    }
  }

  /** Removal is announced before registry unregistration and scene detachment. */
  remove(root: Object3D): void {
    this.removed.add(root);
    for (const visual of this.visuals.values()) if (!this.present(visual.node)) this.release(visual);
  }
  add(root: Object3D): void { root.traverse(node => this.removed.delete(node)); }
  private release(visual: Visual): void {
    visual.triads?.remove(visual);
    robotTools.current?.pointMarkers?.resetCursor();
    for (const handle of visual.handles) { drawnRobotPoints.delete(handle); handle.dispose(); }
    visual.names.dispose(); this.visuals.delete(visual.node);
  }
  clear(): void {
    for (const visual of this.visuals.values()) this.release(visual);
    this.removed = new WeakSet();
    this.preview = undefined;
    this.ringTexture?.dispose(); this.ringTexture = null;
    this.viewer.markRenderDirty?.();
  }
}
