// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * React hook for subscribing to maintenance mode state changes.
 *
 * Returns the current MaintenanceState from the MaintenancePlugin,
 * updated on every 'maintenance-mode-changed' event.
 *
 * Also `useMaintenanceInEditor` (plan-2572 Phase 3, F6): the display rule that
 * lets the guide stepper show in the editor's alarms-only message panel.
 */

import { useState, useEffect, useCallback, useSyncExternalStore } from 'react';
import { useViewer } from './use-viewer';
import type {
  MaintenanceMode,
  MaintenanceState,
  StepResult,
} from '../plugins/demo/maintenance-plugin';
import type { RVViewer } from '../core/rv-viewer';
import { isReleased } from '../core/rv-release-gate';
import { MAINTENANCE_AUTHORING_GATE } from '../core/engine/rv-maintenance-components';

/** Default state when maintenance is idle. */
const IDLE_STATE: MaintenanceState = {
  mode: 'idle' as MaintenanceMode,
  procedure: null,
  currentStep: 0,
  stepResults: [],
  isCameraAnimating: false,
  isLive: false,
  renderModeLocked: false,
};

/**
 * The plugin's state at mount time. A component that mounts AFTER the guide
 * started (the MessagePanel swaps to the MaintenancePanel on the very event
 * that starts it) would otherwise sit in IDLE until the next change and render
 * nothing — the dialog never appeared (plan-522 Phase 5 finding).
 */
function initialState(viewer: ReturnType<typeof useViewer>): MaintenanceState {
  const plugin = viewer.getPlugin?.('maintenance') as { getState?(): MaintenanceState } | undefined;
  return plugin?.getState?.() ?? IDLE_STATE;
}

/** Subscribe to maintenance-mode-changed events. Returns current state. */
export function useMaintenanceMode(): MaintenanceState {
  const viewer = useViewer();
  const [state, setState] = useState<MaintenanceState>(() => initialState(viewer));

  useEffect(() => {
    const off = viewer.on('maintenance-mode-changed' as string, (data: unknown) => {
      const d = data as {
        active: boolean;
        mode: MaintenanceMode;
        procedure: MaintenanceState['procedure'];
        currentStep: number;
        stepResults: StepResult[];
        isCameraAnimating: boolean;
        isLive?: boolean;
        renderModeLocked?: boolean;
      };
      setState({
        mode: d.mode,
        procedure: d.procedure,
        currentStep: d.currentStep,
        stepResults: d.stepResults,
        isCameraAnimating: d.isCameraAnimating,
        isLive: d.isLive ?? false,
        renderModeLocked: d.renderModeLocked ?? false,
      });
    });
    return off;
  }, [viewer]);

  return state;
}

/**
 * use-maintenance-in-editor — may the maintenance guide stepper show while the
 * message panel is otherwise limited to alarms (plan-2572 Phase 3, F6)?
 *
 * True only while the editor's in-place test run is active
 * (`viewer.runtime.isEditorTestActive`, followed through the core event
 * `editor-test-changed`) AND the release gate `maintenance.authoringTools` is
 * open. A display rule only (plugins rule 6): the maintenance plugin runs in
 * every mode either way. Never reads the asset editor (plugins rule 2).
 *
 * Lives here, next to `useMaintenanceMode`, because `MessagePanel` reads both:
 * the panel computes the rule itself instead of App.tsx passing it down, so no
 * protected entry file gains an import (contract-plugins rule 10).
 */

/** The editor test-run flag of a viewer; false for hosts without a runtime. */
function editorTestActive(viewer: RVViewer | null | undefined): boolean {
  return (viewer as { runtime?: { isEditorTestActive?: boolean } } | null | undefined)
    ?.runtime?.isEditorTestActive === true;
}

/** React hook: editor test run active AND authoring gate released. */
export function useMaintenanceInEditor(viewer: RVViewer | null | undefined): boolean {
  const subscribe = useCallback((cb: () => void) => {
    if (!viewer || typeof viewer.on !== 'function') return () => {};
    return viewer.on('editor-test-changed', () => cb());
  }, [viewer]);
  const active = useSyncExternalStore(subscribe, () => editorTestActive(viewer));
  return active && isReleased(MAINTENANCE_AUTHORING_GATE);
}