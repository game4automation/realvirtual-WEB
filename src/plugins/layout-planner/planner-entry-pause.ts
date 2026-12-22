// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { USER_PAUSE_REASON } from '../../core/engine/rv-constants';
import type { RVViewer } from '../../core/rv-viewer';

/**
 * Since 2026-11-25 (Thomas, customer report): entering the planner and opening a document in it leave the
 * simulation stopped (user pause, like the Pause button); Play continues to work; edit gestures keep their own
 * layout-edit pause.
 */
export class PlannerEntryPause {
  private _modeUnsub: (() => void) | null = null;

  attach(viewer: RVViewer): void {
    this._modeUnsub?.();
    // DES and planner share participation, so DES -> planner has no activation hook.
    this._modeUnsub = viewer.on('mode-changed', ({ from, to }) => {
      if (to === 'planner' && from !== 'planner') {
        this.pause(viewer);
      }
    });
  }

  pauseIfPlanner(viewer: RVViewer): void {
    if (viewer.modes?.activeMode === 'planner') {
      this.pause(viewer);
    }
  }

  pause(viewer: RVViewer): void {
    viewer.setSimulationPaused(USER_PAUSE_REASON, true);
  }

  dispose(): void {
    this._modeUnsub?.();
    this._modeUnsub = null;
  }
}
