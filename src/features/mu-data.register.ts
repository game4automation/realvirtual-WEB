// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// @feature-index core 4
import type { FeatureLoader } from '../core/rv-feature-loader';

export const MU_DATA_FEATURE = 'mu-data';

/** Declare before the component prescan; the data core stays behind import(). */
export function defineMUDataFeature(features: FeatureLoader): void {
  features.define({
    id: MU_DATA_FEATURE,
    label: 'MU data',
    authorableComponents: ['MUData', 'MUDataWriter', 'BarcodeReader'],
    activation: ['component:MUData', 'component:MUDataWriter', 'component:BarcodeReader', 'command:mu.data', 'command:mu.data.set', 'command:mu.data.find'],
    origin: 'core',
    load: () => import('./mu-data.body'),
  });
}
