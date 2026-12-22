// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * The planner Library in the asset editor (plan-2730 follow-up, orchestrator 2026-12-11, option A).
 *
 * `editor.placeAsset` consumes the Library's HTML drag (viewport or hierarchy row), but the Library
 * panel lived only in the planner workspace, so the editor had no drag source. This module shows the
 * same panel and its toolbar toggle in the `editor` mode as a SEPARATE UI group, and registers the
 * `layout-planner` window while the editor mode is active.
 *
 * What it deliberately does NOT do: make the planner plugin participate in the editor (contract
 * plugins 6, doc-ui-visibility § 1). The planner runtime, its edit bindings and its drafts stay in
 * planner/des; `LayoutPlannerPlugin.setDragEntry` already ignores drags in the editor, and the
 * editor's drop handler dispatches `editor.placeAsset` (commands-mcp 2). The toggle is a view of
 * `ui.panel.toggle {panelId:'layout-planner'}` (PlannerLibraryButton), like in the planner.
 *
 * Lifetime: installed once from the plugin's `init`, released by the returned function (plugins 4).
 * The window opener is unregistered BEFORE leaving the editor (`mode-changing`), so the planner's own
 * registration on entering the planner is never removed by this module; `registerPanelOpener`'s
 * release only removes its own entry anyway.
 */

import type { ComponentType } from 'react';
import type { RVViewer } from '../../core/rv-viewer';
import type { UISlotProps } from '../../core/rv-ui-plugin';
import { isReleased } from '../../core/rv-release-gate';
import { LayoutLibraryPanelHost } from './LayoutLibraryPanelHost';
import { PlannerLibraryButton } from './PlannerToolbarButtons';
import { LIBRARY_WINDOW_ID, registerLibraryWindow } from './library-window';
import { registerModeOwner } from '../../core/hmi/mode-owned-panels';

/** UI registry id of the editor's Library group (separate from the planner plugin's own slots). */
export const EDITOR_LIBRARY_UI_ID = 'layout-planner:editor-library';
const EDITOR_MODE = 'editor';

/** Show the Library panel and its toggle in the asset editor. No-op while `editor.placeAsset` is unreleased. */
export function installEditorLibrary(viewer: RVViewer): () => void {
  if (!isReleased('editor.placeAsset')) return () => {};
  viewer.uiRegistry.register({
    id: EDITOR_LIBRARY_UI_ID,
    modes: [EDITOR_MODE],
    slots: [
      { slot: 'overlay', component: LayoutLibraryPanelHost as ComponentType<UISlotProps>, order: 100 },
      // After Materials (290) / Forces (295), before Stats (297) in the editor's tool strip.
      { slot: 'button-group', component: PlannerLibraryButton as ComponentType<UISlotProps>, order: 296 },
    ],
  });

  // The panel reconciler closes `layout-planner` outside planner/des unless the editor owns it too.
  const offOwner = registerModeOwner(LIBRARY_WINDOW_ID, EDITOR_MODE);
  let offWindow: (() => void) | null = null;
  const enter = (): void => { offWindow ??= registerLibraryWindow(viewer); };
  const leave = (): void => {
    if (!offWindow) return;
    offWindow();
    offWindow = null;
    // The panel belongs to the editor here; the planner reopens its own on entry.
    if (viewer.leftPanelManager?.isOpen?.(LIBRARY_WINDOW_ID)) viewer.leftPanelManager.close(LIBRARY_WINDOW_ID);
  };
  const offChanging = viewer.on('mode-changing', ({ from }) => { if (from === EDITOR_MODE) leave(); });
  const offChanged = viewer.on('mode-changed', ({ to }) => { if (to === EDITOR_MODE) enter(); });
  if (viewer.modes?.activeMode === EDITOR_MODE) enter();

  return () => {
    offChanging();
    offChanged();
    leave();
    offOwner();
    viewer.uiRegistry.unregister(EDITOR_LIBRARY_UI_ID);
  };
}
