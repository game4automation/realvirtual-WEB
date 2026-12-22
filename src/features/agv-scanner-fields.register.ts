// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// @feature-index core 21
import type { FeatureLoader } from '../core/rv-feature-loader';

export const AGV_SCANNER_FIELDS_FEATURE = 'agv-scanner-fields';

export function defineAgvScannerFieldsFeature(features: FeatureLoader): void {
  features.define({
    id: AGV_SCANNER_FIELDS_FEATURE,
    label: 'AGV scanner fields',
    plugin: { id: AGV_SCANNER_FIELDS_FEATURE, userToggle: true },
    activation: ['component:Agv'],
    origin: 'core',
    load: () => import('./agv-scanner-fields.body'),
  });
}
