// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Consumers of replaced runtime instances; imported only by placement switching. */
import type { Object3D } from 'three';
import type { NodeRegistry } from '../engine/rv-node-registry';
import type { RVDrivesPlayback } from '../engine/rv-drives-playback';
import type { RVDrive } from '../engine/rv-drive';
import type { SignalBindingManager } from '../engine/rv-signal-binding-manager';
import type { RVViewer } from '../rv-viewer';

/** Layout removal is announced before disposal/unregistration. Exclude that
 * subtree immediately; on addition resolve the original recording paths again. */
export function refreshPlayback(playback: RVDrivesPlayback, registry: NodeRegistry, removedRoot?: Object3D): void {
  playback.driveBindings = playback.recording.drives.map(rd => {
    const drive = registry.getByPath<RVDrive>('Drive', rd.path);
    if (!drive) return null;
    for (let n: Object3D | null = drive.node; removedRoot && n; n = n.parent) {
      if (n === removedRoot) return null;
    }
    // A newly built drive joins an already playing recording at the next frame.
    if (playback.isPlaying && !drive.liveControlled && drive.isOwner && !playback.driveBindings.includes(drive)) drive.positionOverwrite = true;
    return drive;
  });
}

/**
 * Runtime structure replacement invalidates cached slot instances even when their
 * paths and source names stayed equal. Re-read through the ordinary mapping/slot
 * resolver, without a bindings-changed notification (signals 8: this is no edit).
 */
export function rebindSignalTargets(manager: SignalBindingManager): void {
  for (const [id, request] of [...manager._requested]) {
    if (manager._registry.getPathForNode(request.node) === null) manager._unbindAllSilent(id);
    else manager._apply(id, request.node, request.mappings);
  }
  manager._syncAddedWatch();
}

/** OFF reconstructs document-owned root components without adding asset content. */
export function refreshPlacementObservers(viewer: Partial<Pick<RVViewer, 'registry' | 'playback' | 'getPlugin'>>, removedRoot?: Object3D): void {
  if (viewer.registry && viewer.playback) refreshPlayback(viewer.playback, viewer.registry, removedRoot);
}
