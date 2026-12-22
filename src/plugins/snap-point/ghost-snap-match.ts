// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * Ghost-snap matcher — magnetic snap for the transient placement ghost.
 *
 * A library asset being dragged out of the catalog lives as a ghost
 * Object3D managed by GhostManager. It is NOT registered in the snap
 * registry (it isn't a placement yet), so the regular SnapMagneticController
 * — which reads moving snaps from the registry — does not see it.
 *
 * `findBestGhostSnap` traverses the ghost subtree on-the-fly, parses every
 * Snap-* node it finds, and tries each one against every compatible
 * registered scene snap. Returns the closest pair within `radius` or null.
 */

import { Matrix4, Vector3 } from 'three';
import type { Camera, Object3D } from 'three';
import { getAssetReference } from '../../core/engine/rv-asset-reference';
import { isAssetSocket, socketAccepts } from '../../core/engine/rv-asset-socket';
import { RV_ORIG_NAME_KEY } from '../../core/engine/rv-authored-keys';
import type {
  SnapPoint,
  SnapPointRegistry,
} from '../../core/engine/rv-snap-point-registry';
import { parseSnapName, type SnapDirection, type SnapFlow, flowsCompatible } from './snap-name-parser';
import { computeSnapAlignedWorldMatrix } from './snap-alignment';

/** A library drag tracks hover, so match SnapPointController's 36 px
 *  DEFAULT_PIXEL_THRESHOLD (the tighter 12 px radius is for picker clicks). */
export const DROP_SOCKET_RADIUS_PX = 36;

/** Snapshot of the drag cursor and the canvas size in CSS pixels. */
export interface GhostSnapCursor {
  ndcX: number;
  ndcY: number;
  width: number;
  height: number;
}

export interface GhostSnapMatch {
  /** Snap-* node found inside the ghost subtree. */
  ghostSnap: Object3D;
  /** Direction parsed from the ghost-snap name. */
  ghostDir: SnapDirection;
  /** Registered scene snap the ghost is closest to. */
  targetSnap: SnapPoint;
  /** Port-to-port metres for findBestGhostSnap, cursor-to-port CSS pixels for findGhostSnapNearScreen. */
  distance: number;
}

interface ParsedGhostSnap {
  node: Object3D;
  dir: SnapDirection;
  typeId: string;
  flow?: SnapFlow;
}

const _ghostPos = new Vector3();
const _targetPos = new Vector3();
const _ghostLocalM = new Matrix4();
const _socketPreviewM = new Matrix4();

/** userData key under which we cache the ghost's parsed snap list. The ghost
 *  subtree is structurally stable while a single library entry is shown, so
 *  we can amortise the `traverse + parseSnapName` cost across many dragover
 *  frames. GhostManager swaps the entire root when switching entries, which
 *  drops the cache with it. */
const GHOST_SNAP_CACHE_KEY = '_ghostSnapCache';

function getGhostSnaps(ghostRoot: Object3D): readonly ParsedGhostSnap[] {
  const cached = ghostRoot.userData[GHOST_SNAP_CACHE_KEY] as ParsedGhostSnap[] | undefined;
  if (cached) return cached;
  const parsed: ParsedGhostSnap[] = [];
  ghostRoot.traverse((n) => {
    const orig = n.userData?.[RV_ORIG_NAME_KEY];
    const p = parseSnapName(typeof orig === 'string' ? orig : n.name);
    if (p) parsed.push({ node: n, dir: p.dir, typeId: p.typeId, flow: p.flow });
  });
  ghostRoot.userData[GHOST_SNAP_CACHE_KEY] = parsed;
  return parsed;
}

/**
 * Find the closest compatible (ghost-snap, scene-snap) pair within `radius`.
 *
 * Ordinary ports require matching typeIds and compatible flows. AssetSockets
 * accept tool counter-snaps by their Accepts list alone, like the picker.
 *
 * Returns null when the ghost has no Snap-* children, no compatible
 * candidate is in range, or `radius <= 0`.
 *
 * Caller MUST have called `ghostRoot.updateMatrixWorld(true)` before invoking
 * — this hot path skips the sweep to avoid duplicating work the caller did.
 * Same for scene snaps: registered placements have current world matrices.
 *
 * `excludeOwner` skips registry snaps whose `ownerRoot === excludeOwner`. When
 * the dragged object is itself a registered placement (the live-draft model),
 * pass its root so it doesn't match its OWN ports.
 */
export function findBestGhostSnap(
  ghostRoot: Object3D,
  registry: SnapPointRegistry,
  radius: number,
  excludeOwner?: Object3D,
): GhostSnapMatch | null {
  return findClosestGhostSnap(ghostRoot, registry, radius, excludeOwner);
}

/**
 * Find the free compatible port nearest the drag cursor, independent of the
 * ghost's floor pose. Only registry positions are projected (no mesh pick).
 * As for findBestGhostSnap, the caller supplies current world matrices.
 */
export function findGhostSnapNearScreen(
  ghostRoot: Object3D,
  registry: SnapPointRegistry,
  camera: Camera,
  cursor: GhostSnapCursor,
  radiusPx: number,
  excludeOwner?: Object3D,
  candidateFilter?: (node: Object3D) => boolean,
): GhostSnapMatch | null {
  if (cursor.width <= 0 || cursor.height <= 0) return null;
  return findClosestGhostSnap(ghostRoot, registry, radiusPx, excludeOwner, { camera, cursor, candidateFilter });
}

function isFreeTarget(c: SnapPoint, excludeOwner?: Object3D): boolean {
  return !c.occupied && c.ownerRoot !== excludeOwner && !!c.object3D.parent
    && (!isAssetSocket(c.object3D) || !getAssetReference(c.object3D));
}

function screenDistance(node: Object3D, camera: Camera, cursor: GhostSnapCursor): number {
  node.getWorldPosition(_targetPos);
  _targetPos.applyMatrix4(camera.matrixWorldInverse);
  if (_targetPos.z >= 0) return Infinity; // Behind the camera, before perspective division.
  _targetPos.applyMatrix4(camera.projectionMatrix);
  if (_targetPos.z < -1 || _targetPos.z > 1) return Infinity;
  const dx = (_targetPos.x - cursor.ndcX) * cursor.width / 2;
  const dy = (_targetPos.y - cursor.ndcY) * cursor.height / 2;
  return Math.hypot(dx, dy);
}

/** A placeholder has no counter-snaps. Pick the closest free socket at drop time. */
export function findFreeSocketNearScreen(
  registry: SnapPointRegistry, camera: Camera, cursor: GhostSnapCursor, excludeOwner: Object3D,
): SnapPoint | null {
  if (cursor.width <= 0 || cursor.height <= 0) return null;
  let best: SnapPoint | null = null;
  let bestDist = DROP_SOCKET_RADIUS_PX;
  for (const candidate of registry.getAll()) {
    if (!isAssetSocket(candidate.object3D) || !isFreeTarget(candidate, excludeOwner)) continue;
    const distance = screenDistance(candidate.object3D, camera, cursor);
    if (distance < bestDist) {
      bestDist = distance;
      best = candidate;
    }
  }
  return best;
}

function findClosestGhostSnap(
  ghostRoot: Object3D,
  registry: SnapPointRegistry,
  radius: number,
  excludeOwner?: Object3D,
  screen?: { camera: Camera; cursor: GhostSnapCursor; candidateFilter?: (node: Object3D) => boolean },
): GhostSnapMatch | null {
  if (radius <= 0) return null;

  const ghostSnaps = getGhostSnaps(ghostRoot);
  if (ghostSnaps.length === 0) return null;

  let best: GhostSnapMatch | null = null;
  let bestDist = radius;
  // A socket can accept a type outside its own registry bucket. Check each
  // target once, preserving template order for equally close counter-snaps.
  for (const c of registry.getAll()) {
    if (screen?.candidateFilter && !screen.candidateFilter(c.object3D)) continue;
    if (!isFreeTarget(c, excludeOwner)) continue;
    const accepts = isAssetSocket(c.object3D) ? socketAccepts(c.object3D) : null;
    for (const g of ghostSnaps) {
      if (accepts) {
        if (isAssetSocket(g.node) || !accepts.includes(g.typeId)) continue;
      } else if (c.typeId !== g.typeId || !flowsCompatible(g.flow, c.flow)) continue;
      const d = screen
        ? screenDistance(c.object3D, screen.camera, screen.cursor)
        : _ghostPos.setFromMatrixPosition(g.node.matrixWorld).distanceTo(c.object3D.getWorldPosition(_targetPos));
      if (d < bestDist) {
        bestDist = d;
        best = { ghostSnap: g.node, ghostDir: g.dir, targetSnap: c, distance: d };
      }
      if (screen) break; // Cursor distance depends only on the target.
    }
  }
  return best;
}

/**
 * Apply the snap-aligned transform of `match` to `ghostRoot`. Mirrors the
 * mutation pattern used by SnapMagneticController.tick.
 */
export function applyGhostSnapAlignment(
  ghostRoot: Object3D,
  match: GhostSnapMatch,
): void {
  const M = computeSnapAlignedWorldMatrix(
    match.targetSnap.object3D,
    ghostRoot,
    match.ghostSnap,
    match.targetSnap.dir,
    match.ghostDir,
  );
  applyGhostWorldMatrix(ghostRoot, M);
}

/**
 * Preview only. The socket and tool counter-snap share a +Z frame. The
 * attachment command validates the counter-snap at the authored tool origin
 * and makes the socket itself the nested root.
 */
export function previewGhostAtSocket(ghostRoot: Object3D, match: GhostSnapMatch): void {
  const socket = match.targetSnap.object3D;
  socket.updateWorldMatrix(true, false);
  match.ghostSnap.updateWorldMatrix(true, false);
  // socketWorld * inverse(counterSnapWorld) * draftWorld
  _socketPreviewM.copy(match.ghostSnap.matrixWorld).invert()
    .multiply(ghostRoot.matrixWorld).premultiply(socket.matrixWorld);
  applyGhostWorldMatrix(ghostRoot, _socketPreviewM);
}

function applyGhostWorldMatrix(ghostRoot: Object3D, M: Matrix4): void {
  // `M` is a WORLD matrix; `ghostRoot.matrix` is LOCAL. Convert through the
  // ghost's parent (if any) so a transformed parent doesn't offset the snap.
  let local: Matrix4 = M;
  if (ghostRoot.parent) {
    ghostRoot.parent.updateWorldMatrix(true, false);
    local = _ghostLocalM.copy(ghostRoot.parent.matrixWorld).invert().multiply(M);
  }
  ghostRoot.matrixAutoUpdate = false;
  ghostRoot.matrix.copy(local);
  local.decompose(ghostRoot.position, ghostRoot.quaternion, ghostRoot.scale);
  ghostRoot.matrixAutoUpdate = true;
  ghostRoot.updateMatrixWorld(true);
}
