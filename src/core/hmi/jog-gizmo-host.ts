// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { RVViewer } from '../rv-viewer';
import type { TransformGizmoHost } from '../engine/rv-transform-gizmo';

/**
 * The host a runtime Jog gizmo needs from its viewer: the live camera, renderer,
 * scene and controls (read on every access, never captured), plus the session's own
 * presence check and menu refresh. Shared by the IK robot Jog (`ik.robot.jog`) and
 * the planner mechanism Jog (`mechanism.plannerJog`, plan-2592 phase 4) so neither
 * couples to the other's kinematics.
 */
export interface JogGizmoHost extends TransformGizmoHost {
  present(): boolean;
  changed(): void;
}

export function jogGizmoHost(viewer: RVViewer, present: () => boolean, changed: () => void): JogGizmoHost {
  return {
    get camera() { return viewer.camera; }, get renderer() { return viewer.renderer; },
    get scene() { return viewer.scene; }, get controls() { return viewer.controls; },
    get pointerPickBlocked() { return viewer.pointerPickBlocked; },
    markRenderDirty: () => viewer.markRenderDirty(), markShadowsDirty: () => viewer.markShadowsDirty(),
    present, changed,
  };
}
