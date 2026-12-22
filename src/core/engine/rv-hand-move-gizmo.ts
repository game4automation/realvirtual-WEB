// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { Object3D, Quaternion, Vector3 } from 'three';
import type { RVMovable } from './rv-free-body';
import type { NodeRegistry } from './rv-node-registry';
import type { HandMoveHost } from './rv-hand-move-gesture';
import { TransformGizmo, type TransformGizmoHandle, type TransformGizmoRotationDelta, type TransformGizmoCallbacks } from './rv-transform-gizmo';
import { registerCanvasPointerTool } from './rv-canvas-pointer-tools';
import { checkMovableDraggable, ensureOwnershipFresh, HandMoveError, MovableHandDrag, requireMovable, type HandMoveViewer } from './rv-hand-move';
import { transformDragBackend } from './rv-movable-drag-backend';

/** One runtime proxy/gizmo setup for Movables and MUs; no scene-content UI. */
const visibleHandGizmos = new WeakMap<HTMLElement, () => void>();
export function createHandMoveGizmo(host: HandMoveHost, proxy: Object3D, options: TransformGizmoCallbacks, disposeOwner: () => void): { gizmo: TransformGizmo; offPointer: () => void } {
  if (!host.gizmoHost) throw new HandMoveError({ code: 'unavailable', reason: 'Hand move gizmo renderer is unavailable' });
  const canvas = host.gizmoHost.renderer.domElement;
  visibleHandGizmos.get(canvas)?.();
  visibleHandGizmos.set(canvas, disposeOwner);
  const gizmo = new TransformGizmo(host.gizmoHost, { runtimeOnly: true, rotateHandlesWithTarget: false, preferCenter: true, ...options });
  gizmo.space = 'local';
  const offPointer = registerCanvasPointerTool(host.gizmoHost.renderer.domElement, e => gizmo.isDragging
    || e.type === 'pointerdown' && e.button === 0 && !host.blocked && !!gizmo.handleAt(e));
  proxy.name = '__rvHandTarget';
  return { gizmo, offPointer: () => {
    offPointer();
    if (visibleHandGizmos.get(canvas) === disposeOwner) visibleHandGizmos.delete(canvas);
  } };
}
export function syncHandMoveProxy(proxy: Object3D, node: Object3D, frame: Object3D | null): void {
  node.updateWorldMatrix(true, false);
  proxy.position.setFromMatrixPosition(node.matrixWorld);
  if (frame) frame.getWorldQuaternion(proxy.quaternion); else proxy.quaternion.identity();
  proxy.updateMatrixWorld(true);
}

/** Explicit subsets; the shared gizmo retains all handles for every other caller. */
export function movableGizmoHandles(movable: Pick<RVMovable, 'Axes' | 'Rotate'>, supportsRotation: boolean): ReadonlySet<TransformGizmoHandle> {
  const handles = new Set<TransformGizmoHandle>();
  for (const axis of ['x', 'y', 'z'] as const) if (movable.Axes.includes(axis.toUpperCase())) handles.add(axis);
  if (movable.Axes === 'XZ' || movable.Axes === 'XYZ') handles.add('center');
  if (supportsRotation) {
    if (movable.Rotate === 'Y') handles.add('ry');
    if (movable.Rotate === 'XYZ') { handles.add('rx'); handles.add('ry'); handles.add('rz'); }
  }
  return handles;
}

/** Unattached world-space UI proxy: origin follows the node, axes follow its parent. */
export class MovableGizmo {
  readonly proxy = new Object3D();
  readonly gizmo: TransformGizmo;
  private drag: MovableHandDrag | null = null;
  private disposed = false;
  private offPointer: () => void;
  private readonly xzNormal = new Vector3(0, 1, 0);
  private configuration?: { movable: RVMovable; parent: Object3D | null; axes: RVMovable['Axes']; rotate: RVMovable['Rotate']; snapMm: number; snapDeg: number };
  constructor(readonly node: Object3D, private readonly host: HandMoveHost) {
    requireMovable(node, host);
    if (!host.gizmoHost) throw new HandMoveError({ code: 'unavailable', reason: 'Movable gizmo renderer is unavailable' });
    this.proxy.name = '__rvMovableHandTarget';
    this.sync();
    const shared = createHandMoveGizmo(host, this.proxy, {
      canDrag: () => {
        ensureOwnershipFresh(host);
        if (host.blocked || checkMovableDraggable(node, host)) return false;
        this.drag = new MovableHandDrag(requireMovable(node, host), host, () => {
          this.drag = null; this.gizmo.cancelDrag('readiness'); this.sync(); host.markDirty();
        });
        return true;
      },
      onChange: () => this.apply(),
      onRotate: delta => this.apply(delta),
      onDragEnd: () => { try { this.drag?.commit(); } catch { this.drag?.cancel(); } this.drag = null; this.sync(); },
      onDragCancel: () => { this.drag?.cancel(); this.drag = null; this.sync(); host.markDirty(); },
    }, () => this.dispose());
    this.gizmo = shared.gizmo;
    this.offPointer = shared.offPointer;
    this.gizmo.space = 'local';
    this.configure(); this.gizmo.attach([this.proxy]);
  }
  private configure(): void {
    const movable = this.host.registry!.componentOn<RVMovable>(this.node, 'Movable')!;
    const previous = this.configuration;
    if (previous?.movable === movable && previous.parent === this.node.parent && previous.axes === movable.Axes
      && previous.rotate === movable.Rotate && previous.snapMm === movable.SnapMm && previous.snapDeg === movable.SnapDeg) return;
    this.configuration = { movable, parent: this.node.parent, axes: movable.Axes, rotate: movable.Rotate, snapMm: movable.SnapMm, snapDeg: movable.SnapDeg };
    // Readiness already checked ownership; the backend supplies rotation capability.
    this.gizmo.setEnabledHandles(movableGizmoHandles(movable, transformDragBackend(this.node).supportsRotation));
    this.gizmo.centerPlaneNormal = movable.Axes === 'XZ' ? this.xzNormal : null;
    // Y snaps absolute home-relative twist in the shared engine; XYZ snaps the ring delta.
    this.gizmo.snap = { translateMm: movable.SnapMm, rotateDeg: movable.Rotate === 'Y' ? 0 : movable.SnapDeg };
  }
  private sync(): void {
    syncHandMoveProxy(this.proxy, this.node, this.node.parent);
  }
  /** Both ring and translation writes use the pose engine shared with MCP. */
  private apply(rotation?: TransformGizmoRotationDelta): void {
    if (!this.drag?.active) { this.gizmo.cancelDrag('ended'); return; }
    try {
      if (rotation) {
        // Handles are aligned to the parent. Apply the snapped angle to the drag-start pose,
        // without inferring it from the proxy's absolute orientation or an Euler branch.
        const axis = new Vector3(); axis[rotation.axis] = 1;
        const delta = new Quaternion().setFromAxisAngle(axis, rotation.angleRad);
        this.drag.rotateParent(delta);
        // The gizmo also rotated the proxy; the handles stay parent-aligned (M-N6), so put it back.
        this.sync();
      } else {
        const position = this.proxy.position.clone();
        if (this.node.parent) position.applyMatrix4(this.node.parent.matrixWorld.clone().invert());
        const axes = this.drag.target.movable.allowedAxes;
        for (const axis of ['x', 'y', 'z'] as const) if (!axes[axis]) position[axis] = this.drag.start.position[axis];
        this.drag.apply({ positionMm: position.multiplyScalar(1000).toArray() });
      }
      this.host.markDirty();
    }
    catch (error) {
      this.gizmo.cancelDrag(error instanceof HandMoveError ? error.refusal.code : 'write-failed');
      if (!(error instanceof HandMoveError)) throw error;
    }
  }
  update(): boolean {
    if (this.disposed) return false;
    ensureOwnershipFresh(this.host);
    if (this.host.blocked || checkMovableDraggable(this.node, this.host)) { this.dispose(); return false; }
    this.configure();
    if (!this.gizmo.isDragging) this.sync();
    this.gizmo.update(); return true;
  }
  dispose(): void { if (this.disposed) return; this.disposed = true; this.gizmo.dispose(); this.drag?.cancel(); this.drag = null; this.offPointer(); }
}

const controllers = new WeakMap<NodeRegistry, MovableGizmoController>();
export function movableGizmoFor(viewer: HandMoveViewer): MovableGizmoController | undefined {
  return viewer.registry ? controllers.get(viewer.registry) : undefined;
}
/** One visible Movable gizmo per viewer; feature owns all registrations and listeners. */
export class MovableGizmoController {
  private registry: NodeRegistry | null = null;
  private session: MovableGizmo | null = null;
  private offs: Array<() => void> = [];
  private enabled = false;
  constructor(private readonly host: HandMoveHost, private readonly changed: () => void = () => {}) {}
  activate(): void {
    this.enabled = true;
    this.bind();
    if (this.offs.length) return;
    for (const event of ['simulation-reset', 'mode-changing', 'simulation-mode-changed', 'runtime-attach-changed', 'layout-content-removed', 'model-cleared'] as const)
      this.offs.push(this.host.on(event, () => this.hide()));
  }
  bind(): void {
    if (this.registry === this.host.registry) return;
    this.clear(); this.registry = this.host.registry;
    if (this.registry) controllers.set(this.registry, this);
  }
  isShown(node: Object3D): boolean { return this.session?.node === node; }
  set(node: Object3D, on: boolean): void {
    ensureOwnershipFresh(this.host); requireMovable(node, this.host);
    if (!on) { if (this.isShown(node)) this.hide(); return; }
    if (this.isShown(node)) return;
    this.hide(); this.session = new MovableGizmo(node, this.host); this.changed();
  }
  hide(): void { if (!this.session) return; this.session.dispose(); this.session = null; this.changed(); }
  frame(): void { if (!this.enabled) return; this.bind(); if (this.session && !this.session.update()) { this.session = null; this.changed(); } }
  clear(): void { this.hide(); if (this.registry && controllers.get(this.registry) === this) controllers.delete(this.registry); this.registry = null; }
  dispose(): void { this.enabled = false; this.clear(); for (const off of this.offs.splice(0)) off(); }
}
