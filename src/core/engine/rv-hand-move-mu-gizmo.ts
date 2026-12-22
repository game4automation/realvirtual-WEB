// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { Object3D } from 'three';
import { createHandMoveGizmo, syncHandMoveProxy } from './rv-hand-move-gizmo';
import { MuHandDrag, checkMuHandNodes, muHandReadiness, type MuHandViewer, type MuHandDrop } from './rv-hand-move-mu';
import type { RVMovingUnit } from './rv-mu';
import { isLiveCarrier } from './rv-mu-manipulation';
import type { HandMoveHost } from './rv-hand-move-gesture';
import type { TransformGizmo } from './rv-transform-gizmo';

/** MU defaults: world XYZ translation, world-Y ring, screen-plane centre, no
 * configured grid (Shift retains the shared gizmo's 10 mm / 90 degree grid).
 * No Movable component or authored properties are fabricated on runtime MUs.
 */
export class MuHandGizmo {
  readonly proxy = new Object3D();
  readonly gizmo: TransformGizmo;
  private readonly mus: readonly RVMovingUnit[];
  private readonly tm: MuHandViewer['transportManager'];
  private drag: MuHandDrag | null = null;
  private drop: MuHandDrop | null = null;
  private offs: Array<() => void> = [];
  private disposed = false;
  constructor(private readonly viewer: MuHandViewer, private readonly host: HandMoveHost, readonly nodes: readonly Object3D[], private readonly refused: (reason: string) => void) {
    // Validate the complete group without taking a hold until the first handle press.
    this.tm = viewer.transportManager;
    this.mus = checkMuHandNodes(viewer, nodes);
    this.nodes = this.mus.map(mu => mu.node);
    syncHandMoveProxy(this.proxy, this.nodes[0], null);
    const shared = createHandMoveGizmo(host, this.proxy, {
      canDrag: () => {
        if (host.blocked) return false;
        try { this.drag = new MuHandDrag(viewer).attach(this.nodes); this.drop = { point: this.proxy.position.clone(), free: true }; return true; }
        catch (error) { refused(error instanceof Error ? error.message : String(error)); return false; }
      },
      onChange: () => this.preview(),
      onRotate: rotation => {
        if (!this.drop) return;
        this.drop.yawDeltaDeg = rotation.angleRad * 180 / Math.PI;
        this.preview(true);
      },
      onDragEnd: () => {
        try { if (this.drag && this.drop) this.drag.commit(this.drop); }
        catch (error) { refused(error instanceof Error ? error.message : String(error)); }
        this.drag = null; this.drop = null; this.sync(); host.markDirty();
      },
      onDragCancel: () => { this.drag?.cancel(); this.drag = null; this.drop = null; this.sync(); host.markDirty(); },
    }, () => this.dispose());
    this.gizmo = shared.gizmo;
    this.gizmo.setEnabledHandles(new Set(['x', 'y', 'z', 'center', 'ry']));
    this.gizmo.snap = { translateMm: 0, rotateDeg: 0 };
    this.gizmo.attach([this.proxy]);
    this.offs.push(shared.offPointer);
    for (const event of ['simulation-reset', 'mode-changing', 'simulation-mode-changed', 'runtime-attach-changed', 'layout-content-removed', 'model-cleared'] as const)
      this.offs.push(host.on(event, () => this.dispose()));
  }
  private sync(): void { syncHandMoveProxy(this.proxy, this.nodes[0], null); }
  private preview(rotation = false): void {
    if (!this.drag || !this.drop) return;
    try {
      if (!rotation) this.drop.point.copy(this.proxy.position);
      const result = this.drag.preview(this.drop);
      if (!result.ok && result.reason) this.refused(result.reason);
      if (rotation) this.sync();
      this.host.markDirty();
    } catch (error) { this.gizmo.cancelDrag('readiness'); this.refused(error instanceof Error ? error.message : String(error)); }
  }
  update(): boolean {
    if (this.disposed) return false;
    const tm = this.viewer.transportManager;
    const invalid = !tm || tm !== this.tm || this.host.blocked || muHandReadiness(this.viewer)
      || (this.drag ? !this.drag.validate() : this.mus.some(mu => !isLiveCarrier(tm, mu)));
    if (invalid) { this.dispose(); return false; }
    if (!this.drag) this.sync();
    this.gizmo.update(); return true;
  }
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true; this.gizmo.dispose(); this.drag?.cancel(); this.drag = null;
    for (const off of this.offs.splice(0)) off();
  }
}
