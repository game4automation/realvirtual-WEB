// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Live-draft posing and socket drops for the layout planner library drag (LOP #918).
 *
 * `poseDraft` places the dragged draft for one pointer frame: an AssetSocket (robot flange) near the
 * cursor wins first, otherwise the floor re-drag pipeline runs (bbox + grid snap, then the 3D magnet).
 * `attachDraftToSocket` hands a socket drop to the `layout.snapAttach` command.
 */
import type { Camera, Mesh, Object3D, Vector3 } from 'three';
import { isAssetSocket } from '../../core/engine/rv-asset-socket';
import { webPivotMountHeight } from '../../core/engine/rv-placement-pivot';
import type { SnapPoint, SnapPointRegistry } from '../../core/engine/rv-snap-point-registry';
import { commandRegistry } from '../../core/hmi/rv-command-registry';
import { buildSnapAttachArgs } from '../../core/hmi/snap-attach-args';
import { SNAP_ATTACH_KEY } from '../../core/hmi/snap-attach-key';
import type { RVViewer } from '../../core/rv-viewer';
import {
  applyGhostSnapAlignment,
  DROP_SOCKET_RADIUS_PX,
  findBestGhostSnap,
  findFreeSocketNearScreen,
  findGhostSnapNearScreen,
  previewGhostAtSocket,
  type GhostSnapCursor,
  type GhostSnapMatch,
} from '../snap-point/ghost-snap-match';
import { DEFAULT_MAGNET_RADIUS_M } from '../snap-point/snap-magnetic-controller';
import type { SnapPointPlugin } from '../snap-point';
import type { BboxSnapController } from './bbox-snap';
import { dropToSurface } from './model-cache';
import { isPlaceholderNode } from './placeholder-node';
import type { LibraryCatalogEntry } from './rv-layout-store';

export interface DraftPoseInput {
  node: Object3D;
  originalScale: Vector3;
  rawX: number | undefined;
  rawZ: number | undefined;
  ndc: GhostSnapCursor | undefined;
  camera: Camera;
  /** null while the root still carries placeholder geometry (plan-371 §2.7). */
  registry: SnapPointRegistry | null | undefined;
  bboxSnap: BboxSnapController | null;
  gridEnabled: boolean;
  gridSizeMm: number;
}

/**
 * Pose the draft for one frame. Returns the snap match in effect, null for a plain floor pose,
 * or undefined when there is neither a socket near the cursor nor a floor hit (nothing posed).
 */
export function poseDraft(p: DraftPoseInput): GhostSnapMatch | null | undefined {
  const { node, registry } = p;
  let match: GhostSnapMatch | null = null;
  // The flange may be high above the floor or the cursor ray may miss the floor altogether; only the
  // fallback needs a floor hit. The cursor match is kept to AssetSockets: ordinary floor ports keep
  // their 3D magnet feel unchanged. Self-excluded so the draft's own ports never match themselves.
  if (p.ndc && registry?.size) {
    match = findGhostSnapNearScreen(node, registry, p.camera, p.ndc, DROP_SOCKET_RADIUS_PX, node, isAssetSocket);
  }
  if (!match) {
    if (p.rawX === undefined || p.rawZ === undefined) return undefined;
    node.scale.copy(p.originalScale);
    // Lazily arm magnetic bbox snap (idempotent; armForDrag excludes the moving root → no self-snap).
    if (p.bboxSnap && !p.bboxSnap.isArmed) p.bboxSnap.armForDrag(node);
    // bbox + grid snap on XZ (mirrors the FloorGizmo re-drag).
    let nx = p.rawX;
    let nz = p.rawZ;
    const custom = p.bboxSnap?.applySnap(nx, nz, 'free') ?? null;
    if (custom?.snappedX) nx = custom.x;
    if (custom?.snappedZ) nz = custom.z;
    const step = p.gridEnabled ? p.gridSizeMm / 1000 : 0;
    if (step > 0) {
      if (!custom?.snappedX) nx = Math.round(nx / step) * step;
      if (!custom?.snappedZ) nz = Math.round(nz / step) * step;
    }
    // Baseline pose before the 3D magnet probe (Y=0, no rotation).
    node.position.set(nx, 0, nz);
    node.rotation.set(0, 0, 0);
    node.updateMatrixWorld(true);
    if (registry?.size) match = findBestGhostSnap(node, registry, DEFAULT_MAGNET_RADIUS_M, node);
  }
  node.visible = true;
  if (match) {
    if (isAssetSocket(match.targetSnap.object3D)) previewGhostAtSocket(node, match);
    else applyGhostSnapAlignment(node, match);
  }
  return match;
}

/**
 * A port match already defines the full pose. For unmatched drafts, WebPivot.MountHeight
 * takes precedence over surface drops (plan-2592 K4). Sources dropped onto a transport
 * surface also centre on the belt so spawned MUs start centred.
 */
export function applyDraftHeight(
  node: Object3D, viewer: RVViewer, store: { readonly dropToSurface: boolean },
  targets: Mesh[] | null, isSource: boolean,
): void {
  const mount = webPivotMountHeight(node);
  if (mount) node.position.y = mount;
  else if (store.dropToSurface && targets) dropToSurface(node, viewer.scene, targets, isSource);
}

/**
 * A placeholder has no ports. Capture its socket at commit while simulation is paused
 * and let snapAttach resolve the loaded tool's counter-snap.
 */
export function findPlaceholderSocket(
  viewer: RVViewer, node: Object3D, ndc?: GhostSnapCursor,
): SnapPoint | null {
  if (!ndc || !isPlaceholderNode(node)) return null;
  const registry = viewer.getPlugin<SnapPointPlugin>('snap-point')?.getRegistry();
  return registry ? findFreeSocketNearScreen(registry, viewer.camera, ndc, node) ?? null : null;
}

/**
 * Attach a library entry to a socket through `layout.snapAttach`. `discardDraft` runs after the
 * arguments are built and before dispatch (the preview must be gone before the command places).
 * With `ownSnapName` a refusal throws; without it (placeholder path, compatibility checked only
 * now) a refusal places nothing: a late floor fallback could land in a later drag or another
 * document (the command answers 'stale' after a switch).
 */
export async function attachDraftToSocket(
  viewer: RVViewer, entry: LibraryCatalogEntry, target: SnapPoint, targetId: string | null,
  discardDraft: () => void, ownSnapName?: string,
): Promise<string | null> {
  const registry = viewer.getPlugin<SnapPointPlugin>('snap-point')?.getRegistry();
  const args = registry && buildSnapAttachArgs(target, targetId, registry, viewer.registry, entry, ownSnapName);
  discardDraft();
  if (!args) throw new Error('The target snap has no node-identity address');
  const result = await commandRegistry.execute<{ id?: string; placementId?: string }>(
    'layout.snapAttach', args, { origin: 'ui', buttonKey: SNAP_ATTACH_KEY, viewer },
  );
  if (result.ok) return result.value?.id ?? result.value?.placementId ?? null;
  if (ownSnapName !== undefined) throw new Error(result.reason);
  console.warn('[LayoutPlanner] Socket attachment refused:', result.reason);
  return null;
}
