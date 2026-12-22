// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Matrix4, Vector3, type Camera, type Object3D } from 'three';
import type { RVMovingUnit, InstancedMovingUnit } from './rv-mu';
import type { MUDataStore } from './rv-mu-data';
import { muDataIdOf } from './rv-mu-data-access';
import { subscribeMUDataChanges } from './rv-mu-data-doc-access';
import { muDataPathsTouch, muDataSummary } from './rv-mu-data-display';
import {
  createLabelSprite, makeLabelCanvas, replaceLabelTexture,
  LABEL_SUPERSAMPLE, type LabelSpriteHandles,
} from './rv-label-sprite';

export const MU_DATA_LABEL_LIMIT = 64;
// Render-space metres, not authored component properties (component-model 5–7).
export const MU_DATA_LABEL_FADE_START = 12;
export const MU_DATA_LABEL_FADE_END = 20;
/** CSS pixels per 24 logical canvas pixels (one data row); padding scales with the rows. */
export const MU_DATA_LABEL_MAX_LINE_PX = 18;
export const MU_DATA_LABEL_STACK_GAP_PX = 4;

type DisplayMU = RVMovingUnit | InstancedMovingUnit;
type EachMU = (visit: (mu: DisplayMU) => void) => void;

interface LabelSlot {
  id: number;
  mu: DisplayMU;
  handles: LabelSpriteHandles;
  dirty: boolean;
  seen: boolean;
  anchor: Vector3;
  loadRootId: number;
  loadDepth: number;
  screenY: number;
  screenHalfHeight: number;
  screenX: number;
  screenHalfWidth: number;
  clipW: number;
}

function noRaycast(): void { /* Runtime overlay: never enters picking. */ }

/** Lazy feature-owned overlay. Stable frames allocate no vectors or draw canvases.
 * Engine IDs identify logical MUs; every frame resolves their current representation.
 * No node registration, bake claim, chunk geometry or pick target is created.
 */
export class MUDataLabelPool {
  private readonly slots: Array<LabelSlot | null> = new Array(MU_DATA_LABEL_LIMIT).fill(null);
  private readonly byId = new Map<number, LabelSlot>();
  private readonly position = new Vector3();
  private readonly cameraPosition = new Vector3();
  private readonly projected = new Vector3();
  private readonly viewProjection = new Matrix4();
  private readonly rootScale = new Vector3();
  private readonly ordered: Array<LabelSlot | null> = new Array(MU_DATA_LABEL_LIMIT).fill(null);
  private camera: Camera | null = null;
  private viewportHeight = 0;
  private readonly offChange: () => void;
  private readonly offMembership: () => void;
  private enabled: boolean;
  private selectedNodes: readonly Object3D[] = [];
  private hoveredNode: Object3D | null = null;
  private hoveredMUId: number | null = null;
  private readonly focusNodes: Object3D[] = [];
  private readonly focusIds: number[] = [];
  private readonly focusDepths: number[] = [];
  private disposed = false;

  constructor(
    private readonly store: MUDataStore,
    private readonly root: Object3D,
    private readonly markDirty: () => void,
    enabled = false,
  ) {
    this.enabled = enabled;
    this.offChange = subscribeMUDataChanges({ active: true, store }, ({ id, path, changed }) => {
      if (!changed) return;
      const slot = this.byId.get(id);
      const paths = store.labelPaths(id);
      for (let i = 0; i < Math.min(6, paths.length); i++) {
        if (!muDataPathsTouch(paths[i], path)) continue;
        if (slot) slot.dirty = true;
        this.markDirty();
        return;
      }
      const fields = store.fields(id);
      for (let i = 0; i < fields.length; i++) {
        if (fields[i].ShowOnLabel && (path.length === 0 || path[0] === fields[i].Name)) {
          if (slot) slot.dirty = true;
          this.markDirty();
          return;
        }
      }
    });
    this.offMembership = store.onMembershipChange((id) => {
      if (id === null) this.clear();
      else this.remove(id);
      this.markDirty();
    });
  }

  get size(): number { return this.byId.size; }

  setEnabled(enabled: boolean): void {
    if (this.disposed || this.enabled === enabled) return;
    this.enabled = enabled;
    if (!enabled) this.clear();
    this.markDirty();
  }

  /** Node identity follows the existing picking/selection pipeline, including child hits. */
  setFocus(selectedNodes: readonly Object3D[], hoveredNode: Object3D | null, hoveredMUId: number | null = null): void {
    if (this.selectedNodes !== selectedNodes || this.hoveredNode !== hoveredNode) {
      this.focusNodes.length = 0;
      for (const node of selectedNodes) this.focusNodes.push(node);
      if (hoveredNode) this.focusNodes.push(hoveredNode);
    }
    this.selectedNodes = selectedNodes;
    this.hoveredNode = hoveredNode;
    this.hoveredMUId = hoveredMUId;
  }

  private focused(mu: DisplayMU): boolean {
    if (muDataIdOf(mu) === this.hoveredMUId) return true;
    for (let i = 0; i < this.focusNodes.length; i++) if (this.focusIds[i] === muDataIdOf(mu)) return true;
    return false;
  }

  /** Resolve to the nearest logical MU, so a selected load does not also select its carrier. */
  private readonly resolveFocus = (mu: DisplayMU): void => {
    // Never match a whole instance pool by its shared mesh node.
    if (mu.isInstanced || mu.logicalLifecycleEnded || mu.markedForRemoval) return;
    for (let i = 0; i < this.focusNodes.length; i++) {
      let depth = 0;
      for (let node: Object3D | null = this.focusNodes[i]; node && depth < this.focusDepths[i]; node = node.parent, depth++) {
        if (node === mu.node) {
          this.focusIds[i] = muDataIdOf(mu);
          this.focusDepths[i] = depth;
          break;
        }
      }
    }
  };

  /** Runs on render, including pause/camera movement; never in a fixed tick. */
  update(eachMU: EachMU, camera: Camera, viewportHeight: number): void {
    if (this.disposed) return;
    if (!this.enabled && this.selectedNodes.length === 0 && !this.hoveredNode && this.hoveredMUId === null) {
      if (this.byId.size) this.clear();
      return;
    }
    if (!this.enabled) {
      for (let i = 0; i < this.focusNodes.length; i++) {
        this.focusIds[i] = -1; this.focusDepths[i] = Infinity;
      }
      eachMU(this.resolveFocus);
    }
    this.camera = camera;
    this.viewportHeight = viewportHeight;
    camera.getWorldPosition(this.cameraPosition); // Also refreshes the view matrix after camera movement.
    this.viewProjection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.root.getWorldScale(this.rootScale);
    for (let i = 0; i < this.slots.length; i++) {
      const slot = this.slots[i];
      if (slot) slot.seen = false;
    }
    // Refresh existing slots first, so departed/distant MUs release capacity
    // before new candidates enter. Both callbacks are allocated once per pool.
    eachMU(this.refresh);
    for (let i = 0; i < this.slots.length; i++) {
      const slot = this.slots[i];
      if (slot && !slot.seen) this.remove(slot.id);
    }
    eachMU(this.acquire);
    this.stackLoads();
  }

  private readonly refresh = (mu: DisplayMU): void => {
    const slot = this.byId.get(muDataIdOf(mu));
    if (!slot || !this.locate(mu)) return;
    slot.mu = mu; // Promotion preserves the ID, but replaces the MU representation.
    slot.seen = true;
    if (slot.dirty) this.redraw(slot);
    this.place(slot);
  };

  private readonly acquire = (mu: DisplayMU): void => {
    if (this.byId.size >= MU_DATA_LABEL_LIMIT || this.byId.has(muDataIdOf(mu)) || !this.locate(mu)) return;
    const fields = this.store.fields(muDataIdOf(mu));
    let visible = this.store.labelPaths(muDataIdOf(mu)).length > 0;
    for (let i = 0; i < fields.length; i++) {
      if (fields[i].ShowOnLabel && this.store.get(muDataIdOf(mu), fields[i].Name) !== undefined) { visible = true; break; }
    }
    if (!visible) return;
    const canvas = this.canvas(muDataIdOf(mu));
    const handles = createLabelSprite(canvas, { name: '__rvMUDataLabel' });
    handles.sprite.raycast = noRaycast;
    handles.sprite.userData._rvMUDataLabel = true;
    const slot: LabelSlot = { id: muDataIdOf(mu), mu, handles, dirty: false, seen: true,
      anchor: new Vector3(), loadRootId: muDataIdOf(mu), loadDepth: 0,
      screenY: 0, screenHalfHeight: 0, screenX: 0, screenHalfWidth: 0, clipW: 1 };
    for (let i = 0; i < this.slots.length; i++) {
      if (this.slots[i] === null) { this.slots[i] = slot; break; }
    }
    this.byId.set(muDataIdOf(mu), slot);
    this.root.add(handles.sprite);
    this.place(slot);
  };

  private locate(mu: DisplayMU): boolean {
    if (!this.enabled && !this.focused(mu)) return false;
    if (mu.logicalLifecycleEnded || mu.markedForRemoval) return false;
    for (let node: Object3D | null = mu.node; node; node = node.parent) {
      if (!node.visible) return false;
    }
    // CAD origins can be metres away from the part. The transport bounds include
    // the local centre offset, also for instances sharing an InstancedMesh.
    mu.updateAABB();
    this.position.copy(mu.aabb.center);
    this.position.x += mu.aabb.halfSize.x + 0.12;
    this.position.y += mu.aabb.halfSize.y + 0.12;
    return this.position.distanceToSquared(this.cameraPosition) < MU_DATA_LABEL_FADE_END ** 2;
  }

  private place(slot: LabelSlot): void {
    const { material } = slot.handles;
    const distance = this.position.distanceTo(this.cameraPosition);
    material.opacity = Math.min(1, Math.max(0,
      (MU_DATA_LABEL_FADE_END - distance) / (MU_DATA_LABEL_FADE_END - MU_DATA_LABEL_FADE_START)));
    slot.anchor.copy(this.position);
    this.projectBillboard(slot);
  }

  private projectBillboard(slot: LabelSlot): void {
    const { sprite, aspect } = slot.handles;
    sprite.position.copy(slot.anchor);
    // The overlay root can be transformed by its owner; keep the MU anchor world-based.
    this.root.worldToLocal(sprite.position);
    const lines = slot.handles.texture.image.height / LABEL_SUPERSAMPLE / 24;
    let height = 0.035 * lines;
    // The sprite shader offsets its corners in view space. This works for both
    // perspective (clipW = depth) and orthographic (clipW = 1), including zoom.
    const camera = this.camera!;
    const p = this.viewProjection.elements;
    const anchor = slot.anchor;
    slot.clipW = p[3] * anchor.x + p[7] * anchor.y + p[11] * anchor.z + p[15];
    const projection = camera.projectionMatrix.elements;
    const ndcPerMetre = Math.abs(projection[5]) / Math.max(1e-6, Math.abs(slot.clipW));
    if (this.viewportHeight > 0) {
      height = Math.min(height, lines * MU_DATA_LABEL_MAX_LINE_PX * 2 / (this.viewportHeight * ndcPerMetre));
    }
    // Compensate the overlay parent's scale; the cap applies to the rendered billboard.
    sprite.scale.set(height * aspect / Math.max(1e-6, Math.abs(this.rootScale.x)),
      height / Math.max(1e-6, Math.abs(this.rootScale.y)), 1);
    this.projected.copy(anchor).applyMatrix4(this.viewProjection);
    slot.screenY = this.projected.y;
    slot.screenX = this.projected.x;
    slot.screenHalfHeight = height * ndcPerMetre / 2;
    slot.screenHalfWidth = slot.screenHalfHeight * aspect * Math.abs(projection[0] / projection[5]);
  }

  /** At most 64 visible slots. Reuse the ordering buffer and scratch vector every frame.
   * LoadedOn is the transport load tree, independent of scene parenting or enumeration order.
   * Shallower labels come first; siblings in the same tree also receive separate rows.
   */
  private stackLoads(): void {
    let count = 0;
    for (let i = 0; i < this.slots.length; i++) {
      const slot = this.slots[i];
      if (!slot) continue;
      let root = slot.mu;
      slot.loadDepth = 0;
      while (!root.isInstanced && root.loadedOn) { root = root.loadedOn; slot.loadDepth++; }
      slot.loadRootId = muDataIdOf(root);
      let j = count++;
      while (j > 0 && this.ordered[j - 1]!.loadDepth > slot.loadDepth) {
        this.ordered[j] = this.ordered[j - 1]; j--;
      }
      this.ordered[j] = slot;
    }
    const gap = this.viewportHeight > 0 ? 2 * MU_DATA_LABEL_STACK_GAP_PX / this.viewportHeight : 0;
    for (let i = 0; i < count; i++) {
      const slot = this.ordered[i]!;
      for (let j = 0; j < i; j++) {
        const below = this.ordered[j]!;
        if (below.loadRootId === slot.loadRootId) this.raiseAbove(slot, below, gap);
      }
    }
    this.ordered.fill(null); // Do not retain consumed MUs between frames.
  }

  /** Move only world Y. No inverse projection or camera-plane offset may change an MU's X/Z. */
  private raiseAbove(slot: LabelSlot, below: LabelSlot, gap: number): void {
    if (slot.clipW <= 0 || below.clipW <= 0) return;
    const p = this.viewProjection.elements;
    const projection = this.camera!.projectionMatrix.elements;
    const xRatio = Math.abs(projection[0] / projection[5]);
    // Normally world-up projects vertically. For a rolled camera it can project
    // horizontally; separate the rectangles along that axis while still raising world Y.
    const horizontal = Math.abs((p[4] - slot.screenX * p[7]) / xRatio)
      > Math.abs(p[5] - slot.screenY * p[7]);
    const center = horizontal ? slot.screenX : slot.screenY;
    const a = horizontal ? p[4] : p[5];
    const sign = Math.sign(a - center * p[7]);
    if (sign === 0) return; // Looking exactly along world-up: no finite vertical separation.
    const half = horizontal ? slot.screenHalfWidth : slot.screenHalfHeight;
    const target = sign * (horizontal ? below.screenX : below.screenY)
      + (horizontal ? below.screenHalfWidth : below.screenHalfHeight) + gap * (horizontal ? xRatio : 1);
    if (sign * center - half >= target) return;
    const lines = slot.handles.texture.image.height / LABEL_SUPERSAMPLE / 24;
    const axisScale = Math.abs(horizontal ? projection[0] : projection[5])
      * (horizontal ? slot.handles.aspect : 1);
    const normalHalf = .035 * lines * axisScale / 2;
    const capHalf = this.viewportHeight > 0 ? lines * MU_DATA_LABEL_MAX_LINE_PX / this.viewportHeight
      * (horizontal ? slot.handles.aspect * xRatio : 1) : Infinity;
    // Solve (N + A*dy - halfSize) / (W + C*dy) = target for both size
    // branches. The smaller positive solution clears the actual capped rectangle.
    const n = sign * center * slot.clipW;
    const normalDenominator = sign * a - target * p[7];
    let dy = normalDenominator > 1e-9 ? (target * slot.clipW - n + normalHalf) / normalDenominator : Infinity;
    const capDenominator = sign * a - (target + capHalf) * p[7];
    if (Number.isFinite(capHalf) && capDenominator > 1e-9) {
      dy = Math.min(dy, ((target + capHalf) * slot.clipW - n) / capDenominator);
    }
    if (!Number.isFinite(dy) || dy <= 0 || slot.clipW + p[7] * dy <= 1e-6) return;
    slot.anchor.y += dy;
    this.projectBillboard(slot); // Raising world Y can change depth and therefore the pixel cap.
  }

  private canvas(id: number): HTMLCanvasElement {
    const fields = this.store.fields(id);
    const paths = this.store.labelPaths(id);
    let count = Math.min(6, paths.length);
    for (let i = 0; i < fields.length; i++) {
      if (fields[i].ShowOnLabel && this.store.get(id, fields[i].Name) !== undefined) count++;
    }
    return makeLabelCanvas(384, 12 + count * 24, (ctx, w, h) => {
      ctx.fillStyle = 'rgba(15, 20, 28, 0.88)';
      ctx.fillRect(0, 0, w, h);
      ctx.font = '18px sans-serif';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = '#ffffff';
      let row = 0;
      for (let i = 0; i < fields.length; i++) {
        const field = fields[i];
        const value = this.store.get(id, field.Name);
        if (!field.ShowOnLabel || value === undefined) continue;
        ctx.fillText(`${field.Name}: ${String(value)}`, 8, 18 + row++ * 24, w - 16);
      }
      for (let i = 0; i < Math.min(6, paths.length); i++) {
        const path = paths[i];
        const summary = muDataSummary(this.store.get(id, path));
        const characters = summary.length > 24 ? Array.from(summary) : null;
        const text = characters && characters.length > 24 ? `${characters.slice(0, 24).join('')}\u2026` : summary;
        ctx.fillText(`${path[path.length - 1] ?? 'Data'}: ${text}`, 8, 18 + row++ * 24, w - 16);
      }
    });
  }

  private redraw(slot: LabelSlot): void {
    const canvas = this.canvas(slot.id);
    slot.handles.texture = replaceLabelTexture(slot.handles.sprite, canvas);
    slot.handles.aspect = canvas.width / Math.max(1, canvas.height);
    slot.dirty = false;
  }

  private remove(id: number): void {
    const slot = this.byId.get(id);
    if (!slot) return;
    slot.handles.sprite.removeFromParent();
    slot.handles.texture.dispose();
    slot.handles.material.dispose();
    // Sprite geometry is shared by Three.js, and is never ours to dispose.
    this.byId.delete(id);
    for (let i = 0; i < this.slots.length; i++) {
      if (this.slots[i] === slot) { this.slots[i] = null; break; }
    }
  }

  clear(): void {
    for (let i = 0; i < this.slots.length; i++) {
      const slot = this.slots[i];
      if (slot) this.remove(slot.id);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.offChange();
    this.offMembership();
    this.clear();
  }
}
