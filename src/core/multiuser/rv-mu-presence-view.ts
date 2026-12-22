// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Presence display (plan-2620 P3): one ghost per other participant (a cone in view direction plus
 * a name tag in the participant colour) and the other participants' selections as emphasis in
 * their colour with a name label beside the part.
 *
 * - plugins 8: everything sits on the overlay layer in the plugin's own overlay root; labels are
 *   canvas sprites under the label contract, anchored beside the part, not on it.
 * - bake-picking 15/18: ghosts never pick (`_highlightOverlay`, no-op raycast); selections go
 *   through the plugin's `overlay.emphasize` channels, i.e. the highlighter's pooled overlay
 *   objects, never the chunks.
 * - plugins 4: `dispose()` releases every geometry, material, texture and emphasis channel.
 * - Several participants on one part: the outline of the one who marked it last, a label with
 *   all names. The own local selection is never touched (aux emphasis, not the selection).
 */

import { ConeGeometry, Group, Mesh, MeshBasicMaterial, Object3D, Quaternion, Vector3, Box3 } from 'three';
import { DEFAULT_SELECTION_STYLE } from '../engine/rv-highlight-manager';
import { HIGHLIGHT_OVERLAY_LAYER } from '../engine/rv-group-registry';
import { createLabelSprite, type LabelSpriteHandles } from '../engine/rv-label-sprite';
import { hexColor, type PresenceParticipant, type PresenceSnapshot } from './rv-mu-presence';

/** The host's presence colour: the viewer's standard selection blue (existing constant). */
export const PRESENCE_HOST_COLOR = hexColor(DEFAULT_SELECTION_STYLE.overlayColor);
/** Emphasis channel prefix inside the multiuser plugin's overlay namespace. */
export const PRESENCE_CHANNEL_PREFIX = 'presence:';

/** The part of the plugin's `OverlayFacade` the view uses. */
export interface PresenceOverlay {
  readonly scene: Object3D;
  emphasize(targets: readonly (string | Object3D)[] | null, channel?: string, opts?: { color?: number }): void;
  markDirty(): void;
}

const GHOST_LERP = 0.25;
const REFERENCE_FPS = 60;
const CONE_RADIUS = 0.08;
const CONE_HEIGHT = 0.25;
const LABEL_HEIGHT = 0.1;
const FORWARD = new Vector3(0, 0, 1);

interface Ghost {
  group: Group;
  pivot: Object3D;
  cone: Mesh;
  material: MeshBasicMaterial;
  label: LabelSpriteHandles | null;
  name: string;
  color: string;
  target: Vector3;
  targetRotation: Quaternion;
  placed: boolean;
}
interface SelectionLabel { node: Object3D; offset: Vector3; label: LabelSpriteHandles | null }

/** A label canvas: name text on a dark plate with a colour bar. Undefined without a DOM. */
function labelCanvas(text: string, color: string): HTMLCanvasElement | undefined {
  if (typeof document === 'undefined') return undefined;
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) return undefined;
  const font = 'bold 28px sans-serif';
  ctx.font = font;
  const width = Math.min(1024, Math.ceil(ctx.measureText(text).width) + 36);
  canvas.width = width; canvas.height = 44;
  ctx.font = font;
  ctx.fillStyle = 'rgba(0,0,0,0.8)';
  ctx.beginPath(); ctx.roundRect(0, 0, width, 44, 8); ctx.fill();
  ctx.fillStyle = color; ctx.fillRect(0, 0, 8, 44);
  ctx.fillStyle = '#ffffff'; ctx.textBaseline = 'middle';
  ctx.fillText(text, 20, 23);
  return canvas;
}

function makeLabel(text: string, color: string, name: string): LabelSpriteHandles | null {
  const canvas = labelCanvas(text, color);
  if (!canvas) return null;
  const handles = createLabelSprite(canvas, { name, filtering: 'linear' });
  handles.sprite.scale.set(LABEL_HEIGHT * handles.aspect, LABEL_HEIGHT, 1);
  handles.sprite.raycast = () => {};
  return handles;
}
function disposeLabel(label: LabelSpriteHandles | null): void {
  if (!label) return;
  label.sprite.removeFromParent(); label.texture.dispose(); label.material.dispose();
}
function colorNumber(color: string): number { return parseInt(color.slice(1), 16); }

export class MuPresenceView {
  private readonly ghosts = new Map<string, Ghost>();
  private readonly labels = new Map<string, SelectionLabel>();
  private readonly channels = new Set<string>();
  private geometry: ConeGeometry | null = null;
  private poseVersion = -1;
  private selectionVersion = -1;
  private disposed = false;
  private readonly scratch = new Vector3();
  private readonly box = new Box3();

  constructor(
    private readonly overlay: PresenceOverlay,
    /** Exact address resolution (node-identity 4); undefined when it does not resolve. */
    private readonly resolve: (address: string) => Object3D | undefined,
  ) {}

  /** Ghost count (tests, panel). */
  get ghostCount(): number { return this.ghosts.size; }
  ghost(id: string): Readonly<Ghost> | undefined { return this.ghosts.get(id); }
  /** The emphasis channels currently in use (tests). */
  get activeChannels(): readonly string[] { return [...this.channels]; }
  selectionLabel(address: string): Readonly<SelectionLabel> | undefined { return this.labels.get(address); }

  /**
   * Called in the render frame. Applies a changed snapshot and moves ghosts towards their targets.
   * Returns whether a ghost is still moving (the caller requests another frame).
   */
  update(snapshot: PresenceSnapshot, selfId: string | undefined, dtSeconds: number): boolean {
    if (this.disposed) return false;
    if (snapshot.poseVersion !== this.poseVersion) { this.poseVersion = snapshot.poseVersion; this.syncGhosts(snapshot, selfId); }
    if (snapshot.selectionVersion !== this.selectionVersion) {
      this.selectionVersion = snapshot.selectionVersion; this.syncSelections(snapshot, selfId);
    }
    for (const entry of this.labels.values()) {
      if (entry.label) entry.label.sprite.position.copy(entry.node.getWorldPosition(this.scratch)).add(entry.offset);
    }
    const t = 1 - Math.pow(1 - GHOST_LERP, Math.max(0, dtSeconds) * REFERENCE_FPS);
    let moving = false;
    for (const ghost of this.ghosts.values()) {
      if (!ghost.placed) { ghost.group.position.copy(ghost.target); ghost.pivot.quaternion.copy(ghost.targetRotation); ghost.placed = true; continue; }
      ghost.group.position.lerp(ghost.target, t);
      ghost.pivot.quaternion.slerp(ghost.targetRotation, t);
      if (ghost.group.position.distanceToSquared(ghost.target) > 1e-8 || ghost.pivot.quaternion.angleTo(ghost.targetRotation) > 1e-4) moving = true;
    }
    return moving;
  }

  private syncGhosts(snapshot: PresenceSnapshot, selfId: string | undefined): void {
    for (const [id, ghost] of this.ghosts) {
      const p = snapshot.participants.get(id);
      if (!p || !p.pose || id === selfId) this.removeGhost(id, ghost);
    }
    for (const p of snapshot.participants.values()) {
      if (p.id === selfId || !p.pose) continue;
      const ghost = this.ghosts.get(p.id) ?? this.createGhost(p);
      if (ghost.name !== p.name || ghost.color !== p.color) this.restyleGhost(ghost, p);
      ghost.target.fromArray(p.pose.pos);
      ghost.targetRotation.setFromUnitVectors(FORWARD, this.scratch.fromArray(p.pose.dir).normalize());
    }
    this.overlay.markDirty();
  }

  private createGhost(p: PresenceParticipant): Ghost {
    if (!this.geometry) {
      this.geometry = new ConeGeometry(CONE_RADIUS, CONE_HEIGHT, 16);
      this.geometry.rotateX(Math.PI / 2); // tip along +Z, the view direction
    }
    const material = new MeshBasicMaterial({ color: colorNumber(p.color), transparent: true, opacity: 0.85, depthTest: false, depthWrite: false, toneMapped: false });
    const cone = new Mesh(this.geometry, material);
    cone.name = 'multiuser-ghost-cone';
    cone.layers.set(HIGHLIGHT_OVERLAY_LAYER);
    cone.renderOrder = 998;
    cone.userData._highlightOverlay = true; // never a pick source (isPickableMesh)
    cone.raycast = () => {};
    const pivot = new Object3D();
    pivot.add(cone);
    const group = new Group();
    group.name = `multiuser-ghost:${p.id}`;
    group.add(pivot);
    const ghost: Ghost = {
      group, pivot, cone, material, label: null, name: p.name, color: p.color,
      target: new Vector3(), targetRotation: new Quaternion(), placed: false,
    };
    this.attachGhostLabel(ghost);
    this.overlay.scene.add(group);
    this.ghosts.set(p.id, ghost);
    return ghost;
  }

  private attachGhostLabel(ghost: Ghost): void {
    disposeLabel(ghost.label);
    ghost.label = makeLabel(ghost.name, ghost.color, 'multiuser-ghost-label');
    if (ghost.label) {
      ghost.label.sprite.position.set(0, CONE_RADIUS + LABEL_HEIGHT, 0); // above the cone, beside it
      ghost.group.add(ghost.label.sprite);
    }
  }

  private restyleGhost(ghost: Ghost, p: PresenceParticipant): void {
    ghost.name = p.name; ghost.color = p.color;
    ghost.material.color.setHex(colorNumber(p.color));
    this.attachGhostLabel(ghost);
  }

  private removeGhost(id: string, ghost: Ghost): void {
    ghost.group.removeFromParent();
    ghost.material.dispose();
    disposeLabel(ghost.label);
    this.ghosts.delete(id);
  }

  private syncSelections(snapshot: PresenceSnapshot, selfId: string | undefined): void {
    // Owner of a part = the participant who marked it last; the label lists everyone on it.
    const parts = new Map<string, { owner: PresenceParticipant; all: PresenceParticipant[] }>();
    for (const p of snapshot.participants.values()) {
      if (p.id === selfId) continue;
      for (const address of p.selection) {
        const entry = parts.get(address);
        if (!entry) parts.set(address, { owner: p, all: [p] });
        else { entry.all.push(p); if (p.stamp > entry.owner.stamp) entry.owner = p; }
      }
    }
    const perOwner = new Map<string, { color: string; nodes: Object3D[] }>();
    const keep = new Set<string>();
    for (const [address, entry] of parts) {
      const node = this.resolve(address);
      if (!node) continue; // unresolvable: dropped, never guessed
      const bucket = perOwner.get(entry.owner.id) ?? { color: entry.owner.color, nodes: [] };
      bucket.nodes.push(node); perOwner.set(entry.owner.id, bucket);
      keep.add(address);
      const names = entry.all.slice().sort((a, b) => b.stamp - a.stamp).map(p => p.name).join(', ');
      this.placeSelectionLabel(address, node, names, entry.owner.color);
    }
    for (const [address, entry] of this.labels) if (!keep.has(address)) { disposeLabel(entry.label); this.labels.delete(address); }
    const used = new Set<string>();
    for (const [id, bucket] of perOwner) {
      const channel = PRESENCE_CHANNEL_PREFIX + id;
      used.add(channel);
      this.overlay.emphasize(bucket.nodes, channel, { color: colorNumber(bucket.color) });
    }
    for (const channel of this.channels) if (!used.has(channel)) this.overlay.emphasize(null, channel);
    this.channels.clear();
    for (const channel of used) this.channels.add(channel);
    this.overlay.markDirty();
  }

  private placeSelectionLabel(address: string, node: Object3D, text: string, color: string): void {
    const existing = this.labels.get(address);
    const key = `${text}|${color}`;
    if (existing && existing.node === node && existing.label?.sprite.userData.presenceKey === key) return;
    if (existing) disposeLabel(existing.label);
    // Anchor beside the part: above its bounds where it has any, else above its origin.
    node.updateWorldMatrix(true, true);
    const origin = node.getWorldPosition(new Vector3());
    this.box.setFromObject(node);
    const offset = this.box.isEmpty()
      ? new Vector3(0, 0.15, 0)
      : new Vector3(this.box.max.x - origin.x, this.box.max.y - origin.y + 0.05, this.box.max.z - origin.z);
    const label = makeLabel(text, color, 'multiuser-selection-label');
    if (label) {
      label.sprite.userData.presenceKey = key;
      label.sprite.center.set(0, 0); // grows to the side of the anchor, not over the part
      label.sprite.position.copy(origin).add(offset);
      this.overlay.scene.add(label.sprite);
    }
    this.labels.set(address, { node, offset, label });
  }

  /** Release ghosts, labels and emphasis channels (leave, timeout, model clear, deactivation). */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const [id, ghost] of [...this.ghosts]) this.removeGhost(id, ghost);
    for (const entry of this.labels.values()) disposeLabel(entry.label);
    this.labels.clear();
    for (const channel of this.channels) this.overlay.emphasize(null, channel);
    this.channels.clear();
    this.geometry?.dispose(); this.geometry = null;
    this.overlay.markDirty();
  }
}
