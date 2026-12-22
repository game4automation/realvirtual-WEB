// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// @feature-index core 24
import type { FeatureLoader } from '../core/rv-feature-loader';
export function defineTryThisFeature(features: FeatureLoader): void {
  features.define({ id: 'try-this', label: 'Try this', origin: 'core',
    activation: ['component:Showcase'], load: () => import('./try-this.body') });
}
