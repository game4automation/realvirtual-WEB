// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { Vector3, type Object3D, type OrthographicCamera, type PerspectiveCamera, type Sprite } from 'three';
import type { RVViewer } from '../rv-viewer';
import type { GizmoHandle } from './rv-gizmo-manager';
import type { OverlayCategory } from '../overlay-visibility-store';
import { isReleased } from '../rv-release-gate';
import { HIGHLIGHT_OVERLAY_LAYER } from './rv-group-registry';
import { worldPerPixelAtDepth } from './rv-screen-space-scale';
import { ikPointBindingStatus, ikPointBindingVersion } from './rv-ik-point-binding';
import { drawnRobotPoints, robotTools } from './rv-robot-tools-port';
import { PATH_POINT_BUBBLE_LABEL_PX, PATH_POINT_BUBBLE_PX, PATH_POINT_BUBBLE_TEXT,
  PATH_POINT_BUBBLE_TEXT_OUTLINE, PATH_POINT_BUBBLE_TEXT_OUTLINE_WIDTH } from './rv-path-colors';

const noRaycast = (): void => {};
/** A drawn IK point already owns its PLC-name glyph beside its ordinal. Plain MotionTargets keep their own name. */
function hasDrawnPlcName(node: Object3D): boolean {
  if (!robotTools.current?.pointNames) return false;
  for (const [handle, point] of drawnRobotPoints) {
    if (point.node === node && point.path.userData.realvirtual?.IKPath && handle.root.visible && handle.root.parent) return true;
  }
  return false;
}
function overlay(object: Object3D): void {
  object.userData._highlightOverlay = true;
  object.layers.set(HIGHLIGHT_OVERLAY_LAYER);
  object.raycast = noRaycast;
  object.frustumCulled = false;
}

/** Public binding glyphs, reached only through the on-demand RobotTools seam. */
export function createRobotPointNames(viewer: RVViewer, nodes: readonly Object3D[], labels: readonly GizmoHandle[], category: OverlayCategory) {
  return createPointNames(viewer, nodes, labels, category, false);
}

/** MotionTargets use Variable, falling back to their node names, with the existing point-name typography
 * and screen placement, independently of PLC bindings and ordinal labels. */
export function createMotionTargetNames(viewer: RVViewer, nodes: readonly Object3D[], labels: readonly GizmoHandle[], category: OverlayCategory) {
  return createPointNames(viewer, nodes, labels, category, true);
}

function createPointNames(viewer: RVViewer, nodes: readonly Object3D[], labels: readonly GizmoHandle[], category: OverlayCategory, nodeNames: boolean) {
  const names = new Map<number, { text: string; handle: GizmoHandle }>();
  const right = new Vector3();
  let bindingRevision = -1;
  return {
    sync(): void {
      const registry = viewer.registry, revision = ikPointBindingVersion();
      if (!registry || !nodeNames && bindingRevision === revision) return;
      bindingRevision = revision;
      for (let i = 0; i < nodes.length; i++) {
        const plcName = isReleased('robot.pointBinding') ? ikPointBindingStatus(registry, nodes[i])?.variable.trim() ?? '' : '';
        const text = nodeNames ? plcName && hasDrawnPlcName(nodes[i]) ? ''
          : String(nodes[i].userData.realvirtual?.MotionTarget?.Variable ?? '').trim() || nodes[i].name : plcName;
        const previous = names.get(i);
        if (previous?.text === text) continue;
        if (!text) { previous?.handle.dispose(); names.delete(i); continue; }
        if (previous) { previous.handle.update({ text }); previous.text = text; }
        else names.set(i, { text, handle: viewer.gizmoManager.create(nodes[i], {
          shape: 'text', text, color: PATH_POINT_BUBBLE_TEXT, opacity: 1,
          textOutlineColor: PATH_POINT_BUBBLE_TEXT_OUTLINE, textOutlineWidth: PATH_POINT_BUBBLE_TEXT_OUTLINE_WIDTH,
          userDataMarker: '_highlightOverlay',
          excludeFromRaycast: true, depthTest: false, renderOrder: 10000, category,
        }) });
        // Mark every descendant, including immediately after glyph redraw.
        names.get(i)!.handle.root.traverse(overlay);
      }
    },
    frame(): void {
      const canvas = viewer.renderer?.domElement;
      if (!canvas || !names.size) return;
      const camera = viewer.camera as PerspectiveCamera | OrthographicCamera;
      right.setFromMatrixColumn(camera.matrixWorld, 0).normalize();
      for (const [index, { handle }] of names) {
        const number = labels[index]?.root, sprite = handle.root as Sprite;
        handle.setVisible(!!number?.visible);
        sprite.traverse(overlay);
        if (!number?.visible) continue;
        const image = sprite.material.map?.image as { width: number; height: number } | undefined;
        if (!image) continue;
        const wpp = worldPerPixelAtDepth(camera, canvas.clientHeight || canvas.height, number.position);
        const scale = PATH_POINT_BUBBLE_LABEL_PX / 28 * wpp;
        sprite.scale.set(image.width * scale, image.height * scale, 1);
        sprite.center.set(.5, .5);
        sprite.position.copy(number.position).addScaledVector(right, (PATH_POINT_BUBBLE_PX / 2 + 5) * wpp + sprite.scale.x / 2);
      }
    },
    dispose(): void {
      for (const { handle } of names.values()) handle.dispose();
      names.clear();
    },
  };
}
