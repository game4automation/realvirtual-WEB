// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// @feature-index core 25

import type { FeatureLoader } from '../core/rv-feature-loader';

export const SELECTION_SIGNALS_FEATURE = 'selection-signals';

export function defineSelectionSignalsFeature(features: FeatureLoader): void {
  features.define({
    id: SELECTION_SIGNALS_FEATURE,
    label: 'Selection signals',
    origin: 'core',
    activation: ['scene:ready'],
    load: () => import('./selection-signals.body'),
  });
}
