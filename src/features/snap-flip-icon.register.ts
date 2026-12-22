// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// @feature-index core 22
import type { FeatureLoader } from '../core/rv-feature-loader';

export const SNAP_FLIP_ICON_FEATURE = 'snap-flip-icon';

export function defineSnapFlipIconFeature(features: FeatureLoader): void {
  features.define({
    id: SNAP_FLIP_ICON_FEATURE,
    label: 'Snap flip icon',
    plugin: { id: SNAP_FLIP_ICON_FEATURE, userToggle: true },
    activation: ['mode:planner', 'mode:des'],
    origin: 'core',
    load: () => import('./snap-flip-icon.body'),
  });
}
