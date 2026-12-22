// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// @feature-index core 12
// plan-2491: the StateStatistics marker (a statistics row for a node that is no material-flow component)
// loads on demand (plugins 9, pattern of web-link.register.ts). Type-only imports - never a value import of the
// body (tier-boundary 7).
import type { FeatureLoader } from '../core/rv-feature-loader';

export const STATE_STATISTICS_FEATURE = 'state-statistics';

export function defineStateStatisticsFeature(features: FeatureLoader): void {
  features.define({
    id: STATE_STATISTICS_FEATURE,
    label: 'State statistics',
    authorableComponents: ['StateStatistics'],
    activation: ['component:StateStatistics'],
    origin: 'core',
    load: () => import('./state-statistics.body'),
  });
}
