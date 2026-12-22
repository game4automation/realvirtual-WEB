// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * useMode — React binding for the workspace ModeManager (plan-198).
 *
 * Subscribes to mode changes via useSyncExternalStore and returns the active
 * mode, the sorted list of registered modes, and a setMode callback.
 *
 * Usage:
 *   const { active, modes, setMode } = useMode();
 */

import { useSyncExternalStore } from 'react';
import { useViewer } from './use-viewer';
import type { ModeId, ModeDescriptor } from '../core/rv-mode-manager';
import type { ModeLockSource } from '../core/share/rv-receiver-lock';
import { reportProblem } from '../core/hmi/problems-store';

export interface UseModeResult {
  /** Active mode id, or null before the first switch. */
  active: ModeId | null;
  /** Modes the switcher offers, sorted by order: the registered ones minus those the open document forbids (`documents[].modes`). */
  modes: ModeDescriptor[];
  /**
   * Switch to a mode through the GUARDED path (runs the leaving mode's exit
   * guards, e.g. the asset editor's unsaved-changes prompt). No-op if already
   * active / unknown / switching / locked / vetoed.
   */
  setMode: (id: ModeId) => void;
  /** True when the workspace is locked to a single mode (dropdown hidden). */
  locked: boolean;
  lockSource: ModeLockSource | null;
}

export function useMode(): UseModeResult {
  const viewer = useViewer();
  // Re-render whenever the active mode (or registry, or lock state) changes.
  useSyncExternalStore(viewer.modes.subscribe, viewer.modes.getSnapshot);
  return {
    active: viewer.modes.activeMode,
    modes: viewer.modes.available(),
    setMode: (id: ModeId) => {
      void viewer.modes.requestMode(id).then(switched => {
        const reason = viewer.modes.lastRefusal;
        if (!switched && reason) reportProblem({
          id: 'workspace-mode-refused', code: 'workspace-mode-refused', severity: 'warning',
          title: 'The workspace could not be opened', detail: reason,
        });
      });
    },
    locked: viewer.modes.lockedMode !== null,
    lockSource: viewer.modes.lockSource,
  };
}
