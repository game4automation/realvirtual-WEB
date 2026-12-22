// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { Vector3 } from 'three';

interface CameraFragmentHost {
  readonly loadGeneration?: number;
  readonly documentOpenId?: number;
  whenSceneReady(): Promise<void>;
  getPlugin(id: string): unknown;
  setCameraPose(position: Vector3, target: Vector3, options: { duration: number }): void;
}

/** One boot handoff: scene, authored layout, entry arrival, then explicit pose. */
export async function applyCameraFragmentAfterArrival(
  viewer: CameraFragmentHost, hash: string, arrival: () => Promise<void>,
): Promise<void> {
  const params = new URLSearchParams(hash.replace(/^#/, ''));
  if (!params.has('cam')) return arrival();
  const parts = params.get('cam')!.split(',');
  const values = parts.map(Number);
  if (parts.length !== 6 || parts.some(part => !part.trim()) || !values.every(Number.isFinite)) {
    console.info('[entry] Invalid cam fragment ignored');
    return arrival();
  }
  const generation = viewer.loadGeneration;
  const documentId = viewer.documentOpenId;
  const stale = () => viewer.loadGeneration !== generation || viewer.documentOpenId !== documentId;
  await viewer.whenSceneReady();
  if (stale()) return;
  const layout = viewer.getPlugin('web-start-layout') as { whenApplied?(): Promise<void> } | undefined;
  try {
    await layout?.whenApplied?.();
  } catch {
    // An authored layout failure must not prevent arrival or the explicit pose.
  }
  if (stale()) return;
  await arrival();
  if (stale()) return;
  viewer.setCameraPose(new Vector3(values[0], values[1], values[2]),
    new Vector3(values[3], values[4], values[5]), { duration: 0 });
}
