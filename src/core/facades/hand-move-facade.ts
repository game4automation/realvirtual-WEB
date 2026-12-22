// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { RVViewer } from '../rv-viewer';
import type { HandMoveHost } from '../engine/rv-hand-move-gesture';

/** Narrow live capability; no body import and no cached model pointer. */
export function handMoveFacade(v: RVViewer): HandMoveHost {
  const gizmoHost = {
    get camera() { return v.camera; },
    get scene() { return v.scene; },
    get renderer() { return v.renderer; },
    get controls() { return v.controls; },
    get pointerPickBlocked() { return v.pointerPickBlocked; },
    markRenderDirty: () => v.markRenderDirty(),
    markShadowsDirty: () => v.markShadowsDirty(),
  };
  return {
    gizmoHost,
    get registry() { return v.registry; },
    get currentModelRoot() { return v.currentModelRoot; },
    get modes() { return v.modes; },
    get runtime() { return v.runtime; },
    get canvas() { return v.renderer?.domElement ?? null; },
    get camera() { return v.camera; },
    get blocked() { return v.pointerPickBlocked; },
    get hoveredNode() { return v.raycastManager?.hoveredContentNode ?? v.raycastManager?.hoveredNode ?? null; },
    pick: event => v.raycastManager?.raycastForRVNodeDetailed(event) ?? null,
    controlsEnabled: () => v.controls.enabled,
    cursorFallback: () => v.webLabelManager.hoveringLink || v.raycastManager?.hoveredNode ? 'pointer' : '',
    setControlsEnabled: enabled => { v.controls.enabled = enabled; },
    markDirty: () => v.markRenderDirty(),
    whenSceneReady: () => v.whenSceneReady(),
    on: v.on.bind(v),
  };
}
