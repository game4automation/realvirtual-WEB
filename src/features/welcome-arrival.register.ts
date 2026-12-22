// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// @feature-index core 32
import type { FeatureLoader } from '../core/rv-feature-loader';

export function defineWelcomeArrivalFeature(features: FeatureLoader): void {
  features.define({
    id: 'welcome-arrival', label: 'Welcome gallery', origin: 'core',
    activation: ['scene:ready'],
    load: () => import('./welcome-arrival.body'),
  });
}
