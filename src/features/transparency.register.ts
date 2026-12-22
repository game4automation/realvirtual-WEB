// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// @feature-index core 15
import type { FeatureLoader } from '../core/rv-feature-loader';

export const TRANSPARENCY_FEATURE = 'transparency';

export function defineTransparencyFeature(features: FeatureLoader): void {
  features.define({
    id: TRANSPARENCY_FEATURE,
    label: 'Transparency',
    activation: ['component:Transparency'],
    origin: 'core',
    load: () => import('./transparency.body'),
  });
}
