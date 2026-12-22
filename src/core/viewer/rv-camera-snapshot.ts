// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-camera-snapshot — the viewer's camera as plain numbers, and the way to
 * put it back (plan-527).
 *
 * Used by the scene store around a reload of the SAME document (a replace from
 * outside): the document's camera preset is neither applied nor persisted there,
 * the camera the user had before the reload is restored instead. Moved out of
 * `scene-store.ts` unchanged (plan-2624, file-size ratchet); it reads and writes
 * the viewer only and knows nothing about the store.
 */

import type { RVViewer } from '../rv-viewer';

/** Camera position and orbit target, in world coordinates. */
export interface SceneCameraSnapshot {
  position: [number, number, number];
  target: [number, number, number];
}

/** The camera as it is now, or null when the viewer has no camera or controls yet. */
export function captureSceneCamera(viewer: RVViewer): SceneCameraSnapshot | null {
  const v = viewer as unknown as {
    camera?: { position?: { x: number; y: number; z: number } };
    controls?: { target?: { x: number; y: number; z: number } };
  };
  const p = v.camera?.position;
  const t = v.controls?.target;
  if (!p || !t) return null;
  return { position: [p.x, p.y, p.z], target: [t.x, t.y, t.z] };
}

/** Put a captured camera back; a null snapshot is a no-op. */
export function restoreSceneCamera(viewer: RVViewer, state: SceneCameraSnapshot | null): void {
  if (!state) return;
  const v = viewer as unknown as {
    cancelCameraAnimation?: () => void;
    camera?: { position?: { set(x: number, y: number, z: number): unknown } };
    controls?: { target?: { set(x: number, y: number, z: number): unknown }; update?: () => void };
    markRenderDirty?: () => void;
  };
  // A preset tween or a fit started by the load would keep moving the camera.
  v.cancelCameraAnimation?.();
  v.camera?.position?.set(...state.position);
  v.controls?.target?.set(...state.target);
  v.controls?.update?.();
  v.markRenderDirty?.();
}
