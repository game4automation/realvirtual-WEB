// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * simulation-reset.body.ts — body of the on-demand SimulationReset feature
 * (plan-2319). Imported ONLY through `simulation-reset.register.ts`. Importing it
 * registers the component (module side effect of `rv-simulation-reset`, reached
 * through the runtime) before `activate` runs.
 */

import type { RVViewer } from '../core/rv-viewer';
import { SIMULATION_RESET_PLUGIN_ID, SimulationResetPlugin } from './simulation-reset-runtime';

//! Installs the per-viewer runtime once. Idempotent — the runtime lives until the viewer is disposed.
export function activate(viewer: RVViewer): void {
  if (viewer.getPlugin(SIMULATION_RESET_PLUGIN_ID)) return;
  viewer.use(new SimulationResetPlugin(), 'core');
}
