// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// @feature-index core 31
import type { FeatureLoader } from '../core/rv-feature-loader';

export function defineAdaptiveQualityFeature(features: FeatureLoader): void {
  features.define({
    id: 'adaptive-quality', label: 'Adaptive quality', origin: 'core', gate: 'visual.adaptiveQuality',
    activation: ['scene:ready', 'command:visual.adaptiveQuality.set', 'command:visual.adaptiveQuality.status'],
    load: () => import('./adaptive-quality.body'),
  });
}
