// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

// @feature-index core 30
import type { FeatureLoader } from '../core/rv-feature-loader';

export function defineSelectOtherFeature(features: FeatureLoader): void {
  features.define({
    id: 'select-other', label: 'Select other', origin: 'core', gate: 'selection.selectOther',
    activation: ['scene:ready'],
    load: () => import('./select-other.body'),
  });
}
