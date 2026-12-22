// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Vector3 } from 'three';
import type { Camera, Material, Object3D } from 'three';
import type { GizmoHandle } from './rv-gizmo-manager';
import { isEffectivelyVisible } from './rv-raycast-manager';
import type { RaycastManager } from './rv-raycast-manager';
import { handMoveCursor } from './rv-hand-move-cursor';
import { drawnRobotPoints, drawnRobotPathLines, pointMarkerGizmos } from './rv-robot-tools-port';
import { canvasPointerTools } from './rv-canvas-pointer-tools';
import { isOverlayVisible, subscribeOverlayVisibility } from '../overlay-visibility-store';
import type { NodeRegistry } from './rv-node-registry';
import type { RVRobotIK } from './rv-robot-ik';
import { pickRobotForPath } from './rv-planner-pick-filter';
import { PATH_POINT_PICK_RADIUS_PX } from './rv-path-colors';

const PRESS_EVENTS = ['pointermove', 'pointerup', 'pointercancel', 'click', 'pointerdown', 'blur'] as const;
type Marker = { node: Object3D; path: Object3D; robot: Object3D; at?: (out: Vector3) => Vector3 };
interface MarkerHost {
  readonly scene: Object3D;
  readonly camera: Camera;
  readonly renderer: { domElement: HTMLCanvasElement };
  readonly raycastManager: RaycastManager | null;
  readonly pointerPickBlocked: boolean;
  readonly registry: NodeRegistry | null;
  readonly selectionManager: { select(path: string): void };
  markRenderDirty?(): void;
}

/** Always-on-top UI handles, like TransformGizmo.handleAt. No geometry ray or
 * acceleration structure. The visualizer registers only what it actually draws,
 * for every shown robot, independently of the editor's selected candidates.
 * Loaded with RobotTools; stable hover does no per-frame work.
 */
export class RobotPointMarkers {
  private readonly projected = new Vector3();
  private readonly view = new Vector3();
  private x = 0;
  private y = 0;
  private width = 0;
  private height = 0;
  private nearest: Object3D | null = null;
  private distance = PATH_POINT_PICK_RADIUS_PX * PATH_POINT_PICK_RADIUS_PX;
  private over = false;
  private hoveredHandle: GizmoHandle | null = null;
  private drawn = false;
  private manager: RaycastManager | null = null;
  private previousCursor: (() => string | null) | null = null;
  private pressed = false;
  private pointerId = -1;
  private releaseTimer: ReturnType<typeof setTimeout> | undefined;
  private overlayOff: (() => void) | null = null;
  private readonly cursor = (): string | null => this.over && !this.host.pointerPickBlocked
    ? 'pointer' : this.previousCursor?.() ?? null;

  constructor(private readonly host: MarkerHost, private readonly cancelLongPress: () => void = () => {}) {
    // Headless hosts (node tests, server-side replay) have no window and no pointer input.
    if (typeof window !== 'undefined') {
      window.addEventListener('pointerdown', this.onDown, true);
      window.addEventListener('pointermove', this.onMove);
    }
    this.syncPaths();
  }

  private readonly onDown = (e: PointerEvent): void => {
    const gizmo = pointMarkerGizmos.get(this.host.scene);
    if (gizmo) this.press(e, gizmo());
  };
  private readonly onMove = (e: PointerEvent): void => {
    if (pointMarkerGizmos.has(this.host.scene)) this.hover(e);
  };
  private toolPointer: PointerEvent | null = null;
  private toolOwned = false;
  private readonly visitTool = (owns: (e: PointerEvent) => boolean): void => {
    if (!this.toolOwned && owns(this.toolPointer!)) this.toolOwned = true;
  };
  private toolOwns(e: PointerEvent): boolean {
    this.toolPointer = e; this.toolOwned = false;
    canvasPointerTools.get(this.host.renderer.domElement)?.forEach(this.visitTool);
    this.toolPointer = null;
    return this.toolOwned;
  }

  /** The eager owner retains only live handles/lines; subscribe lazily, including
   * visuals built before this feature. Gizmo handles already gate their own roots
   * and category presence; plain polylines follow the same category here.
   * plan-2585: objects of the path drawing block (`rv-path-visual.ts`) are never in
   * `drawnRobotPathLines`; their one visibility writer is `PathVisual.setVisibility` (rule V),
   * so this sync only keeps today's plain polylines (gate `path.visual` off).
   */
  readonly syncPaths = (): void => {
    let present = false;
    for (const [line, category] of drawnRobotPathLines) {
      if (line.parent !== this.host.scene) continue;
      line.visible = isOverlayVisible(category);
      present = true;
    }
    if (present && !this.overlayOff) this.overlayOff = subscribeOverlayVisibility(this.syncPaths);
    else if (!present) { this.overlayOff?.(); this.overlayOff = null; }
    this.resetCursor();
    this.host.markRenderDirty?.();
  };

  press(e: PointerEvent, gizmo: { handleAt(e: PointerEvent): boolean } | null): void {
    // Discard bug (2026-12-10): a UI element over the viewport is never a path-point press.
    if (typeof Element !== 'undefined' && e.target instanceof Element && e.target !== this.host.renderer.domElement) return;
    if (e.button !== 0 || this.host.pointerPickBlocked) return;
    const rect = this.host.renderer.domElement.getBoundingClientRect();
    if (e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom) return;
    // Capture runs before the floating popover's own stopPropagation.
    if ((e.target as HTMLElement | null)?.closest?.('[data-rv-popover]') || this.toolOwns(e) || gizmo?.handleAt(e)) return;
    // On-top marker handles precede geometry, just like the shared gizmo.
    const marker = this.pick(e), registry = this.host.registry;
    // Rule 15: opt out of ONLY the planner allow filter in the ONE pipeline.
    // contentNode retains the link even when a placement promotes the hit path.
    const hit = !marker && this.host.raycastManager && pickRobotForPath(this.host.raycastManager, e);
    const node = hit && (hit.contentNode ?? registry?.getNode(hit.path));
    const selected = marker || (node ? registry?.findInParent<RVRobotIK>(node, 'RobotIK')?.node : null);
    const path = selected && registry?.getPathForNode(selected);
    if (path) { this.claim(e); this.host.selectionManager.select(path); }
    // Empty/orbit presses leave the gizmo sticky; normal deselection clears it.
  }

  private readonly inspectMaterial = (node: Object3D): void => {
    const material = (node as Object3D & { material?: Material | Material[] }).material;
    if (!material || !isEffectivelyVisible(node)) return;
    if (Array.isArray(material)) {
      for (let i = 0; i < material.length; i++) if (material[i].visible && material[i].opacity > 0) this.drawn = true;
    } else if (material.visible && material.opacity > 0) this.drawn = true;
  };

  private readonly visit = (marker: Marker, handle: GizmoHandle): void => {
    const { node, path, robot, at } = marker, root = handle.root;
    if (!root.visible || !root.parent || !node.visible || !path.visible || !robot.visible) return;
    // plan-2585 F10: project the DRAWN pose (a running coupled path), never move a model node.
    if (at) at(this.projected); else this.projected.setFromMatrixPosition(node.matrixWorld);
    this.view.copy(this.projected).applyMatrix4(this.host.camera.matrixWorldInverse);
    if (this.view.z >= 0) return;
    this.projected.project(this.host.camera);
    const p = this.projected;
    if (!Number.isFinite(p.x + p.y + p.z) || Math.abs(p.x) > 1 || Math.abs(p.y) > 1 || Math.abs(p.z) > 1) return;
    const dx = (p.x + 1) * this.width / 2 - this.x, dy = (1 - p.y) * this.height / 2 - this.y;
    const distance = dx * dx + dy * dy;
    if (distance > this.distance) return;
    let parent: Object3D | null = root;
    while (parent && parent !== this.host.scene) parent = parent.parent;
    if (!parent || !isEffectivelyVisible(root) || !isEffectivelyVisible(node)
      || !isEffectivelyVisible(path) || !isEffectivelyVisible(robot)) return;
    this.drawn = false; root.traverse(this.inspectMaterial);
    // Only a drawn handle picks: this skips rebuilt group shapes and, without triads,
    // the faded marker of the point under the edit gizmo. With triads (plan-2562,
    // `robot.pointTriad`) that point keeps its dot, so it stays selectable through
    // its ONE entry; the selection ring and the triad batch are no entries here,
    // so no point is ever picked twice.
    if (!this.drawn) return;
    this.distance = distance; this.nearest = node;
  };

  pick(e: { clientX: number; clientY: number }): Object3D | null {
    if (this.host.pointerPickBlocked || !drawnRobotPoints.size) return null;
    const rect = this.host.renderer.domElement.getBoundingClientRect();
    if (!rect.width || !rect.height || e.clientX < rect.left || e.clientX > rect.right
      || e.clientY < rect.top || e.clientY > rect.bottom) return null;
    this.x = e.clientX - rect.left; this.y = e.clientY - rect.top;
    this.width = rect.width; this.height = rect.height; this.nearest = null;
    // UI handle hit area is independent of the visible bubble (bake-picking 15).
    this.distance = PATH_POINT_PICK_RADIUS_PX * PATH_POINT_PICK_RADIUS_PX;
    drawnRobotPoints.forEach(this.visit);
    return this.nearest;
  }

  hover(e: PointerEvent): void {
    if (typeof Element !== 'undefined' && e.target instanceof Element && e.target !== this.host.renderer.domElement) {
      this.resetCursor(); return;
    }
    if (e.buttons || this.toolOwns(e) || (e.target as HTMLElement | null)?.closest?.('[data-rv-popover]') || !this.pick(e)) {
      this.resetCursor(); return;
    }
    const manager = this.host.raycastManager;
    if (manager && this.manager !== manager) {
      this.resetCursor(); this.manager = manager;
      this.previousCursor = manager.cursorOverride; manager.cursorOverride = this.cursor;
    }
    this.over = true;
    let hovered: GizmoHandle | null = null;
    for (const [handle, marker] of drawnRobotPoints) {
      if (marker.node === this.nearest && handle.root.parent === this.host.scene) { hovered = handle; break; }
    }
    if (this.hoveredHandle !== hovered) {
      if (this.hoveredHandle) delete this.hoveredHandle.root.userData._pathPointHovered;
      this.hoveredHandle = hovered;
      if (hovered) hovered.root.userData._pathPointHovered = true;
      this.host.markRenderDirty?.();
    }
    const canvas = this.host.renderer.domElement;
    canvas.style.cursor = handMoveCursor(canvas, 'pointer')!;
  }

  resetCursor(): void {
    if (this.hoveredHandle) {
      delete this.hoveredHandle.root.userData._pathPointHovered;
      this.hoveredHandle = null;
      this.host.markRenderDirty?.();
    }
    if (!this.over && !this.manager) return;
    this.over = false;
    const manager = this.manager;
    if (manager?.cursorOverride === this.cursor) manager.cursorOverride = this.previousCursor;
    const canvas = this.host.renderer.domElement;
    if (canvas.style.cursor === 'pointer') canvas.style.cursor = handMoveCursor(canvas,
      this.previousCursor?.() ?? (manager?.hoveredNode ? 'pointer' : ''))!;
    this.manager = null; this.previousCursor = null;
  }

  /** A handle owns its whole gesture, including release/click after selection
   * hides or rebuilds its visual. Nothing is re-picked on pointerup.
   */
  claim(e: PointerEvent): void {
    // Capture prevents a new viewer timer, as for TransformGizmo. Also clear an
    // older interrupted touch through the viewer's existing cancellation path.
    this.cancelLongPress();
    this.endPress(); this.pointerId = e.pointerId; this.pressed = true;
    for (const type of PRESS_EVENTS) window.addEventListener(type, this.onPressEvent, true);
    e.stopImmediatePropagation(); e.preventDefault();
  }

  private readonly onPressEvent = (e: Event): void => {
    if (e.type === 'blur' || e.type === 'pointerdown') { this.endPress(); return; }
    const pointer = e as PointerEvent;
    if (pointer.pointerId !== undefined && pointer.pointerId !== this.pointerId) return;
    if ((e.type === 'pointerup' || e.type === 'click') && pointer.button !== 0) return;
    e.stopImmediatePropagation(); e.preventDefault();
    if (e.type === 'pointerup') this.releaseTimer = setTimeout(() => this.endPress(), 0);
    if (e.type === 'click' || e.type === 'pointercancel') this.endPress();
  };

  private endPress(): void {
    clearTimeout(this.releaseTimer); this.releaseTimer = undefined;
    if (!this.pressed) return;
    for (const type of PRESS_EVENTS) window.removeEventListener(type, this.onPressEvent, true);
    this.pressed = false; this.pointerId = -1;
  }
  /** Model clear retains the editor's listeners for the next document. */
  clear(): void {
    this.endPress(); this.resetCursor(); this.overlayOff?.(); this.overlayOff = null;
  }
  dispose(): void {
    this.clear();
    if (typeof window === 'undefined') return;
    window.removeEventListener('pointerdown', this.onDown, true);
    window.removeEventListener('pointermove', this.onMove);
  }
}
