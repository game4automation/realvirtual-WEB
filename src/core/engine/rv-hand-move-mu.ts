// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { Quaternion, Vector3, type Object3D } from 'three';
import type { RVMovingUnit, InstancedMovingUnit } from './rv-mu';
import type { RVTransportManager } from './rv-transport-manager';
import type { RVTransportSurface } from './rv-transport-surface';
import { LOAD_OVERLAP_EPS } from './rv-mu-load';
import { holdMU, sceneRootOf, setUserParked } from './rv-mu-hold';
import { isPhysicsOwned } from './rv-mu-owner';
import { refreshWorldMatricesDeep } from './rv-node-transform';
import { muHandReadiness, HandMoveError } from './rv-hand-move-readiness';
import {
  beginUserDrag, cancelUserDrag, carrierOf, checkPlacement,
  checkUserMovable, createHandPlacementJournal, finishHandPlacement, heldReason, isLiveCarrier, REASON_GONE,
  REASON_PHYSICS, REASON_POOLED, REASON_OCCUPIED, REASON_SURFACE_MISS, REASON_NO_SURFACE, rollbackHandPlacement,
  settleHandPlacement, type MuDragSession,
} from './rv-mu-manipulation';

export interface MuHandTarget { kind: 'mu'; node: Object3D; mu: RVMovingUnit }
export interface MuHandViewer {
  readonly transportManager: RVTransportManager | null;
  readonly modes: { readonly activeMode: string | null } | null;
  readonly runtime: { readonly state: string };
  readonly simulationKernel?: { readonly mode: string } | null;
  readonly collisionManager?: { invalidate(): void } | null;
}
export { muHandReadiness } from './rv-hand-move-readiness';
export function muFromHandNode(tm: RVTransportManager, node: Object3D): RVMovingUnit | null {
  for (let cur: Object3D | null = node; cur; cur = cur.parent) {
    const ref = cur.userData._muRef as RVMovingUnit | undefined;
    if (ref && !ref.isInstanced) return carrierOf(ref);
    for (const mu of tm.mus) if (!mu.isInstanced && mu.node === cur) return carrierOf(mu as RVMovingUnit);
  }
  return null;
}
export function checkMuHandNodes(viewer: MuHandViewer, nodes: readonly Object3D[]): RVMovingUnit[] {
  const refusal = muHandReadiness(viewer);
  if (refusal) throw new HandMoveError(refusal);
  const tm = viewer.transportManager!;
  const mus = [...new Set(nodes.map(node => muFromHandNode(tm, node) ?? fail(REASON_GONE, 'mu-gone')))];
  if (!mus.length) fail('At least one carrier is required', 'mu-empty-group');
  for (const mu of mus) { const why = checkUserMovable(tm, mu); if (why) fail(why, muHandRefusalCode(why)); }
  return mus;
}
export interface MuHandPose { id: number; name: string; surface: string | null; position: number[]; quaternion: number[] }
export interface MuHandDrop {
  /** Free: absolute first node origin; conveyor: first collider centre. World metres (legacy mu.move units). */
  point: Vector3;
  free?: boolean;
  surface?: RVTransportSurface | null;
  /** Rigid group rotation about its first node origin, world Y, relative to attach pose. */
  yawDeltaDeg?: number;
}
const Y = new Vector3(0, 1, 0);
function fail(reason: string, code = 'mu-refused'): never { throw new HandMoveError({ code, reason }); }
export function muHandRefusalCode(reason: string): string {
  return reason === REASON_GONE ? 'mu-gone' : reason === REASON_PHYSICS ? 'mu-physics'
    : reason === REASON_POOLED ? 'mu-pooled' : reason === REASON_OCCUPIED ? 'mu-occupied'
    : reason === REASON_SURFACE_MISS ? 'mu-surface-miss' : reason === REASON_NO_SURFACE ? 'mu-no-surface' : 'mu-held';
}

/** The MU target adapter of the shared hand mover. No document, history or macro writes.
 * All members are pre-checked before taking the first hold. Preview changes only poses;
 * final overlap is evaluated with EVERY member at its end pose. Cleanup is one commit.
 */
export class MuHandDrag {
  readonly sessions: MuDragSession[] = [];
  private ended = false;
  private readonly committing = new Set<MuDragSession>();
  /** What the commit released for committed members: holds, ledger bookings, effects (LOP #655). */
  private readonly journal = createHandPlacementJournal();
  private readonly transportStarts = new Map<MuDragSession, Pick<RVMovingUnit,
    'destinationParent' | 'settleSpeed' | 'settleSurface' | 'blockedBy' | 'blocked' | 'vanishElapsed'>>();
  private readonly starts: Array<{ position: Vector3; quaternion: Quaternion }> = [];
  private readonly tm: RVTransportManager;
  constructor(private readonly viewer: MuHandViewer) {
    const refusal = muHandReadiness(viewer);
    if (refusal) throw new HandMoveError(refusal);
    this.tm = viewer.transportManager!;
  }
  get targets(): MuHandTarget[] { return this.sessions.map(({ mu }) => ({ kind: 'mu', node: mu.node, mu })); }
  get active(): boolean { return !this.ended && this.sessions.length > 0; }
  attach(nodes: readonly Object3D[]): this {
    return this.attachCarriers(checkMuHandNodes(this.viewer, nodes));
  }
  attachCarriers(mus: readonly (RVMovingUnit | InstancedMovingUnit)[]): this {
    if (this.sessions.length || this.ended) fail('A hand move is already attached', 'mu-drag-active');
    const unique = [...new Set(mus.map(mu => mu.isInstanced ? mu : carrierOf(mu as RVMovingUnit)))];
    if (!unique.length) fail('At least one carrier is required', 'mu-empty-group');
    const refusal = muHandReadiness(this.viewer);
    if (refusal) throw new HandMoveError(refusal);
    for (const mu of unique) { const why = checkUserMovable(this.tm, mu); if (why) fail(why, muHandRefusalCode(why)); }
    try {
      for (const mu of unique) {
        const session = beginUserDrag(this.tm, mu, this.viewer.collisionManager);
        if ('ok' in session) fail(session.reason, muHandRefusalCode(session.reason));
        this.sessions.push(session);
        this.transportStarts.set(session, {
          destinationParent: session.mu.destinationParent, settleSpeed: session.mu.settleSpeed,
          settleSurface: session.mu.settleSurface, blockedBy: session.mu.blockedBy,
          blocked: session.mu.blocked, vanishElapsed: session.mu.vanishElapsed,
        });
        this.starts.push({ position: session.mu.node.getWorldPosition(new Vector3()), quaternion: session.mu.node.getWorldQuaternion(new Quaternion()) });
      }
    } catch (error) { this.cancel(); throw error; }
    return this;
  }
  private requireActive(): void {
    if (!this.active) fail('Hand move has ended', 'mu-drag-ended');
    const refusal = muHandReadiness(this.viewer);
    if (refusal) throw new HandMoveError(refusal);
    if (this.viewer.transportManager !== this.tm) fail(REASON_GONE, 'mu-gone');
    for (const { mu } of this.sessions) {
      if (!isLiveCarrier(this.tm, mu)) fail(REASON_GONE, 'mu-gone');
      if (isPhysicsOwned(mu)) fail(REASON_PHYSICS, 'mu-physics');
      if (mu.heldBy !== 'user') fail(mu.heldBy ? heldReason(mu.heldBy) : REASON_GONE, 'mu-holder-changed');
    }
  }
  /** For pointer preview, an occupied pose is visible but cannot be committed. */
  preview(drop: MuHandDrop): { ok: boolean; reason: string | null; surface: RVTransportSurface | null } {
    try {
      this.requireActive();
      if (!drop.point.toArray().every(Number.isFinite) || !Number.isFinite(drop.yawDeltaDeg ?? 0)) fail('Position and yawDeltaDeg must be finite', 'mu-invalid-pose');
      const members = new Set(this.sessions.map(s => s.mu));
      const yaw = new Quaternion().setFromAxisAngle(Y, (drop.yawDeltaDeg ?? 0) * Math.PI / 180);
      const anchor = this.starts[0].position;
      // First stage the rigid group in world space. Parents may have transforms.
      for (let i = 0; i < this.sessions.length; i++) {
        const node = this.sessions[i].mu.node;
        const world = this.starts[i].position.clone().sub(anchor).applyQuaternion(yaw).add(drop.point);
        const quaternion = yaw.clone().multiply(this.starts[i].quaternion);
        if (node.parent) { node.parent.updateWorldMatrix(true, false); node.parent.worldToLocal(world); quaternion.premultiply(node.parent.getWorldQuaternion(new Quaternion()).invert()); }
        node.position.copy(world); node.quaternion.copy(quaternion); node.updateMatrix(); refreshWorldMatricesDeep(node);
      }
      if (!drop.free) {
        // Keep legacy collider-centre conveyor placement, including collider height offsets.
        const first = this.sessions[0].mu;
        first.updateAABB();
        const offset = drop.point.clone().sub(first.aabb.center);
        const placements: Vector3[] = [];
        for (const session of this.sessions) {
          session.mu.updateAABB();
          const point = session.mu.aabb.center.clone().add(offset);
          const check = checkPlacement(this.tm, session.mu, point, { surface: drop.surface, excludeCarriers: members }, session.check);
          if (!check.ok || !check.surface) return { ok: false, reason: check.reason, surface: check.surface };
          placements.push(session.mu.node.getWorldPosition(new Vector3()).add(check.delta));
        }
        // Never apply only the first few surface corrections to a refused group.
        for (let i = 0; i < this.sessions.length; i++) {
          const session = this.sessions[i], world = placements[i];
          session.mu.node.parent?.worldToLocal(world);
          session.mu.node.position.copy(world); session.mu.node.updateMatrix(); refreshWorldMatricesDeep(session.mu.node);
        }
      }
      const reason = checkHandGroupOverlap(this.tm, [...members]);
      return { ok: reason === null, reason, surface: drop.free ? null : this.sessions[0].check.surface };
    } catch (error) { this.cancel(); throw error; }
  }
  commit(drop: MuHandDrop): MuHandPose[] {
    try {
      const check = this.preview(drop);
      if (!check.ok) fail(check.reason ?? 'Drop refused', check.reason ? muHandRefusalCode(check.reason) : 'mu-placement-refused');
      this.requireActive();
      for (const session of this.sessions) {
        this.committing.add(session);
        finishHandPlacement(this.tm, session.mu, this.viewer.collisionManager, this.journal);
        if (drop.free) {
          holdMU(session.mu, sceneRootOf(session.mu.node), 'user', { collision: this.viewer.collisionManager });
          setUserParked(session.mu, true);
          session.mu.parentBeforeGrip = null;
        }
      }
      this.tm.refreshDetection();
      const poses = this.sessions.map(({ mu, check: placement }) => ({
        id: mu.id, name: mu.getName(), surface: drop.free ? null : placement.surface!.node.name,
        position: mu.node.getWorldPosition(new Vector3()).toArray(),
        quaternion: mu.node.getWorldQuaternion(new Quaternion()).toArray(),
      }));
      settleHandPlacement(this.journal);
      this.ended = true;
      return poses;
    } catch (error) { this.cancel(); throw error; }
  }
  validate(): boolean {
    try { this.requireActive(); return true; } catch { this.cancel(); return false; }
  }
  cancel(): void {
    if (this.ended) return;
    this.ended = true;
    // Restore the whole group before detection observes any of it.
    const live = this.sessions.some(session => isLiveCarrier(this.tm, session.mu));
    for (const session of this.sessions) {
      // Conveyor commit releases the user hold. Reacquire only a member we
      // committed ourselves; never take a foreign owner's hold during rollback.
      if (this.committing.has(session) && session.mu.heldBy === null && isLiveCarrier(this.tm, session.mu))
        holdMU(session.mu, sceneRootOf(session.mu.node), 'user', { collision: this.viewer.collisionManager });
      const owned = session.mu.heldBy === 'user';
      cancelUserDrag(this.tm, session, this.viewer.collisionManager, false);
      if (owned && this.committing.has(session)) Object.assign(session.mu, this.transportStarts.get(session));
    }
    // Connection holds, flow-ledger bookings and grow/dissolve effects of committed members (LOP #655).
    rollbackHandPlacement(this.journal);
    if (live) this.tm.refreshDetection();
  }
}
export function moveMUs(viewer: MuHandViewer, mus: readonly (RVMovingUnit | InstancedMovingUnit)[], drop: MuHandDrop): MuHandPose[] {
  return new MuHandDrag(viewer).attachCarriers(mus).commit(drop);
}

/** Final-pose overlap, including passive loads, ignoring each carrier's own tree. */
export function checkHandGroupOverlap(tm: RVTransportManager, carriers: readonly RVMovingUnit[]): string | null {
  const OVERLAP_EPS = LOAD_OVERLAP_EPS;
  const members = new Set(carriers);
  const tree = (root: RVMovingUnit | InstancedMovingUnit): (RVMovingUnit | InstancedMovingUnit)[] => root.isInstanced ? [root]
    : [root, ...(root as RVMovingUnit).loadedMus.flatMap(tree)];
  const groups = carriers.map(tree);
  const others = tm.mus.filter(mu => !mu.markedForRemoval && !members.has(mu as RVMovingUnit)).flatMap(tree);
  const overlaps = (a: RVMovingUnit | InstancedMovingUnit, b: RVMovingUnit | InstancedMovingUnit): boolean => {
    a.updateAABB(); b.updateAABB();
    return a.aabb.min.x < b.aabb.max.x - OVERLAP_EPS && a.aabb.max.x > b.aabb.min.x + OVERLAP_EPS
      && a.aabb.min.y < b.aabb.max.y - OVERLAP_EPS && a.aabb.max.y > b.aabb.min.y + OVERLAP_EPS
      && a.aabb.min.z < b.aabb.max.z - OVERLAP_EPS && a.aabb.max.z > b.aabb.min.z + OVERLAP_EPS;
  };
  for (let i = 0; i < groups.length; i++) {
    const candidates = [...others, ...groups.slice(i + 1).flat()];
    for (const mu of groups[i]) for (const other of candidates) if (overlaps(mu, other)) return REASON_OCCUPIED;
  }
  return null;
}

/** Pointer free drops preserve the collider-centre grab offset and current height. */
export function muPointerDrop(mu: RVMovingUnit, hit: Vector3, surface: RVTransportSurface | null): MuHandDrop {
  let point = hit.clone();
  if (!surface) {
    mu.updateAABB();
    point = mu.node.getWorldPosition(new Vector3());
    point.x += hit.x - mu.aabb.center.x;
    point.z += hit.z - mu.aabb.center.z;
  }
  return { point, free: surface === null, surface };
}
