// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { Matrix4, Plane, Ray, Raycaster, Vector2, Vector3, type Camera, type Object3D } from 'three';
import type { EventEmitter } from '../rv-events';
import type { ViewerEvents } from '../rv-viewer-events';
import { closestOnAxis, type TransformGizmoHost } from './rv-transform-gizmo';
import { DRAG_THRESHOLD_PX } from './rv-constants';
import { clearHandMoveCursor, handMoveCursor, setHandMoveCursor } from './rv-hand-move-cursor';
import { clearHandMoveOwnership, ensureOwnershipFresh, handMoveReadiness, checkMovableDraggable, HandMoveError, movablePoseOwner, MovableHandDrag, refreshHandMoveOwnership, requireMovable, type HandMoveViewer } from './rv-hand-move';
import { clearProblem, reportProblem } from '../hmi/problems-store';

export const HAND_MOVE_PROBLEM_CODES = Object.freeze({ conflict: 'movable-transform-conflict', notFree: 'movable-not-free', refused: 'movable-hand-refused' });

export interface HandMoveHost extends HandMoveViewer {
  /** Renderer capability for optional runtime handles; no feature body is imported by the facade. */
  readonly gizmoHost?: TransformGizmoHost;
  readonly canvas: HTMLElement | null;
  readonly camera: Camera;
  readonly blocked: boolean;
  readonly hoveredNode: Object3D | null;
  pick(event: { clientX: number; clientY: number }): { path: string; contentNode?: Object3D; hitPoint: [number, number, number] } | null;
  controlsEnabled(): boolean;
  cursorFallback(): string;
  setControlsEnabled(enabled: boolean): void;
  markDirty(): void;
  whenSceneReady(): Promise<void>;
  on: EventEmitter<ViewerEvents>['on'];
}

/** Parent-frame geometry only. Ray/plane math never performs a scene pick. */
export class HandMoveProjection {
  private readonly inverse = new Matrix4();
  private readonly ray = new Ray();
  private readonly hit = new Vector3();
  private readonly axis = new Vector3();
  private readonly offset: Vector3;
  private readonly plane: Plane;
  private readonly axisStart: number;
  constructor(private readonly drag: MovableHandDrag, grabWorld: Vector3, rayWorld: Ray) {
    const parent = drag.target.node.parent;
    if (parent) this.inverse.copy(parent.matrixWorld).invert();
    const grab = grabWorld.clone().applyMatrix4(this.inverse);
    this.offset = drag.start.position.clone().sub(grab);
    this.plane = new Plane(new Vector3(0, 1, 0), -grab.y);
    const axes = drag.target.movable.Axes;
    if (axes === 'X') this.axis.x = 1;
    if (axes === 'Y') this.axis.y = 1;
    if (axes === 'Z') this.axis.z = 1;
    this.ray.copy(rayWorld).applyMatrix4(this.inverse);
    this.axisStart = closestOnAxis(drag.start.position, this.axis, this.ray.origin, this.ray.direction);
  }
  position(rayWorld: Ray): Vector3 | null {
    this.ray.copy(rayWorld).applyMatrix4(this.inverse);
    if (this.axis.lengthSq()) {
      const t = closestOnAxis(this.drag.start.position, this.axis, this.ray.origin, this.ray.direction);
      return this.hit.copy(this.drag.start.position).addScaledVector(this.axis, t - this.axisStart);
    }
    return this.ray.intersectPlane(this.plane, this.hit) ? this.hit.add(this.offset) : null;
  }
}

export class MovableHandInteraction {
  private drag: { session: MovableHandDrag; projection: HandMoveProjection; id: number; controls: boolean; canvas: HTMLElement } | null = null;
  private pending: { node: Object3D; hit: Vector3; ray: Ray; x: number; y: number; id: number } | null = null;
  private readonly raycaster = new Raycaster();
  private readonly ndc = new Vector2();
  private offs: Array<() => void> = [];
  private enabled = false;
  private generation = 0;
  private readonly problems = new Set<string>();
  constructor(private readonly host: HandMoveHost) {}
  activate(): void {
    if (this.enabled) return;
    this.enabled = true;
    for (const event of ['simulation-reset', 'mode-changing', 'simulation-mode-changed', 'runtime-attach-changed', 'layout-content-removed'] as const)
      this.offs.push(this.host.on(event, () => this.cancel()));
    for (const event of ['layout-content-added', 'layout-content-removed', 'model-loaded', 'plugins-changed'] as const)
      this.offs.push(this.host.on(event, () => { clearHandMoveOwnership(this.host); void this.sceneReady(); }));
    this.offs.push(this.host.on('model-cleared', () => this.clearModel()));
    if (typeof window !== 'undefined') {
      this.host.canvas?.addEventListener('pointerdown', this.down, true);
      window.addEventListener('pointermove', this.move, true);
      window.addEventListener('pointerup', this.up, true);
      window.addEventListener('pointercancel', this.abort, true);
      window.addEventListener('lostpointercapture', this.abort, true);
      window.addEventListener('keydown', this.key, true);
    }
  }
  async sceneReady(): Promise<void> {
    const gen = ++this.generation;
    await this.host.whenSceneReady();
    if (!this.enabled || gen !== this.generation || !this.host.registry) return;
    refreshHandMoveOwnership(this.host);
    this.clearProblems();
    for (const { instance } of this.host.registry.getAll<{ node: Object3D }>('Movable')) {
      const owner = movablePoseOwner(instance.node, this.host);
      if (owner) this.report('movable-transform-conflict', `Movable is not free: ${owner}`, instance.node);
    }
  }
  frame(): void {
    if (!this.enabled) return;
    if (this.drag) {
      if (!this.drag.session.active) { this.release(); return; }
      const failure = checkMovableDraggable(this.drag.session.target.node, this.host);
      if (failure || this.host.blocked) {
        if (failure) this.report(failure.code, failure.reason, this.drag.session.target.node);
        this.cancel();
      }
    }
    this.cursor();
  }
  private target(node: Object3D | null): Object3D | null {
    for (let cur = node; cur; cur = cur.parent) if (this.host.registry?.componentOn(cur, 'Movable')) return cur;
    return null;
  }
  private cursor(): void {
    const canvas = this.host.canvas;
    if (!canvas) return;
    const target = this.target(this.host.hoveredNode);
    const ready = this.enabled && !this.host.blocked && !!target && !checkMovableDraggable(target, this.host);
    const previous = handMoveCursor(canvas);
    setHandMoveCursor(canvas, !!this.drag, ready);
    const current = handMoveCursor(canvas);
    if (current) canvas.style.cursor = current;
    else if (previous) canvas.style.cursor = this.host.cursorFallback();
  }
  private ray(e: { clientX: number; clientY: number }): Ray {
    const rect = this.host.canvas!.getBoundingClientRect();
    this.ndc.set((e.clientX - rect.left) / rect.width * 2 - 1, -(e.clientY - rect.top) / rect.height * 2 + 1);
    this.raycaster.setFromCamera(this.ndc, this.host.camera);
    return this.raycaster.ray;
  }
  private readonly down = (e: PointerEvent): void => {
    if (e.defaultPrevented) return;
    if (!this.enabled || this.drag || e.button !== 0 || e.target !== this.host.canvas || this.host.blocked || handMoveReadiness(this.host)) return;
    const hit = this.host.pick(e);
    if (!hit) return;
    const node = this.target(hit.contentNode ?? this.host.registry?.getNodeExact(hit.path) ?? null);
    if (!node) return;
    this.pending = { node, hit: new Vector3().fromArray(hit.hitPoint), ray: this.ray(e).clone(), x: e.clientX, y: e.clientY, id: e.pointerId };

  };
  private readonly move = (e: PointerEvent): void => {
    const pending = this.pending;
    if (pending && pending.id === e.pointerId) {
      if (Math.hypot(e.clientX - pending.x, e.clientY - pending.y) < DRAG_THRESHOLD_PX) return;
      this.pending = null;
      ensureOwnershipFresh(this.host);
      const failure = checkMovableDraggable(pending.node, this.host) ?? (this.host.blocked ? { code: 'movable-blocked', reason: 'Pointer picking is blocked' } : null);
      if (failure) { this.report(failure.code, failure.reason, pending.node); return; }
      const session = new MovableHandDrag(requireMovable(pending.node, this.host), this.host, () => this.release());
      const canvas = this.host.canvas!;
      this.drag = { session, projection: new HandMoveProjection(session, pending.hit, pending.ray), id: pending.id, controls: this.host.controlsEnabled(), canvas };
      this.host.setControlsEnabled(false);
      try { canvas.setPointerCapture(e.pointerId); } catch { /* synthetic pointer */ }
      this.cursor();
    }
    const drag = this.drag;
    if (drag && !drag.session.active) { this.release(); return; }
    if (!drag || drag.id !== e.pointerId) return;
    e.stopImmediatePropagation(); e.preventDefault();
    if (this.host.blocked) { this.cancel(); return; }
    const position = drag.projection.position(this.ray(e));
    if (!position) return;
    try { drag.session.move(position); this.host.markDirty(); }
    catch (error) { this.failure(error); this.cancel(); }
  };
  private readonly up = (e: PointerEvent): void => {
    if (this.pending?.id === e.pointerId) this.pending = null;
    if (!this.drag || this.drag.id !== e.pointerId || e.button !== 0) return;
    this.move(e);
    if (!this.drag) return;
    try { this.drag.session.commit(); } catch (error) { this.failure(error); }
    this.release();
  };
  private readonly abort = (e: PointerEvent): void => { if (this.drag?.id === e.pointerId || this.pending?.id === e.pointerId) this.cancel(); };
  private readonly key = (e: KeyboardEvent): void => { if (e.key === 'Escape' && this.drag) { e.preventDefault(); e.stopImmediatePropagation(); this.cancel(); } };
  private failure(error: unknown): void {
    if (error instanceof HandMoveError) this.report(error.refusal.code, error.message, this.drag?.session.target.node);
    else throw error;
  }
  private report(code: string, reason: string, node?: Object3D): void {
    const key = code === 'movable-transform-conflict' ? 'conflict' : code === 'movable-not-free' ? 'notFree' : 'refused';
    const path = node ? this.host.registry?.getPathForNode(node) ?? node.name : '';
    const id = `movable:${code}:${path}`;
    this.problems.add(id);
    reportProblem({ id, code: HAND_MOVE_PROBLEM_CODES[key], severity: 'warning', title: 'Move by hand refused', detail: `${code}: ${reason}`, nodePath: path, componentType: 'Movable' });
  }
  private clearProblems(): void { for (const id of this.problems) clearProblem(id); this.problems.clear(); }
  cancel(): void { this.pending = null; this.drag?.session.cancel(); this.release(); }
  private release(): void {
    const drag = this.drag;
    this.drag = null;
    if (drag) {
      this.host.setControlsEnabled(drag.controls);
      try { drag.canvas.releasePointerCapture(drag.id); } catch { /* already released */ }
      this.host.markDirty();
    }
    this.cursor();
  }
  clearModel(): void {
    ++this.generation;
    this.cancel(); this.clearProblems(); clearHandMoveOwnership(this.host);
    if (this.host.canvas) { clearHandMoveCursor(this.host.canvas); this.host.canvas.style.cursor = handMoveCursor(this.host.canvas, '')!; }
  }
  dispose(): void {
    this.enabled = false;
    this.clearModel();
    for (const off of this.offs.splice(0)) off();
    if (typeof window !== 'undefined') {
      this.host.canvas?.removeEventListener('pointerdown', this.down, true);
      window.removeEventListener('pointermove', this.move, true);
      window.removeEventListener('pointerup', this.up, true);
      window.removeEventListener('pointercancel', this.abort, true);
      window.removeEventListener('lostpointercapture', this.abort, true);
      window.removeEventListener('keydown', this.key, true);
    }
  }
}
