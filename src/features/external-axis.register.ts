// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// @feature-index core 16
import type { FeatureLoader } from '../core/rv-feature-loader';

export const EXTERNAL_AXIS_FEATURE = 'external-axis';

export function defineExternalAxisFeature(features: FeatureLoader): void {
  features.define({
    id: EXTERNAL_AXIS_FEATURE,
    label: 'External axis',
    activation: ['component:ExternalAxis'],
    origin: 'core',
    load: () => import('./external-axis.body'),
  });
}
