// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { RVViewer } from '../core/rv-viewer';
import type { entryViewPreset } from '../core/rv-entry-intent';
import { commandRegistry } from '../core/hmi/rv-command-registry';

// plan-2456: camera preset fitting stays behind the entry's on-demand boundary.
export async function applyEntryViewPreset(
  viewer: RVViewer, preset: NonNullable<ReturnType<typeof entryViewPreset>>,
): Promise<void> {
  const [{ presetPose }, { boxCorners, fitPoseInRegion }] = await Promise.all([
    import('../plugins/mcp-bridge/rv-camera-presets-math'), import('../core/hmi/camera-fit'),
  ]);
  const bounds = viewer.computeNodeBounds([viewer.currentModelRoot!]);
  const pose = presetPose(preset, bounds);
  const viewport = viewer.renderer.domElement.getBoundingClientRect();
  const canvas = { x: viewport.x, y: viewport.y, w: viewport.width, h: viewport.height };
  const fit = !bounds.isEmpty() && canvas.w > 0 && canvas.h > 0
    ? fitPoseInRegion({
      points: boxCorners(bounds), viewDir: pose.position.clone().sub(pose.target), up: pose.up,
      fovDeg: viewer.fov, canvas, region: canvas, fill: 1,
    }) : pose;
  const flight = await commandRegistry.execute('camera.flyTo', {
    position: fit.position.toArray(), target: fit.target.toArray(), up: pose.up.toArray(), durationSec: 0,
  }, { origin: 'ui', viewer });
  if (!flight.ok) console.warn('[entry] Camera preset refused', flight);
}
