// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// @feature-index core 13
// plan-2319: the SimulationReset component and its runtime load on demand
// (plugins 9, pattern of signal-connector.register.ts). Every viewer declares the
// feature; the load path awaits `component:SimulationReset` before the bake.
// Type-only imports — never a value import of the body (tier-boundary 7).
import type { FeatureLoader } from '../core/rv-feature-loader';

export const SIMULATION_RESET_FEATURE = 'simulation-reset';

export function defineSimulationResetFeature(features: FeatureLoader): void {
  features.define({
    id: SIMULATION_RESET_FEATURE,
    label: 'Signal-triggered simulation reset',
    authorableComponents: ['SimulationReset'],
    activation: ['component:SimulationReset'],
    origin: 'core',
    load: () => import('./simulation-reset.body'),
  });
}
