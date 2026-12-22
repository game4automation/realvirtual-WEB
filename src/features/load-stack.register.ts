// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// @feature-index core 6
import type { FeatureLoader } from '../core/rv-feature-loader';

export const LOAD_STACK_FEATURE = 'load-stack';

/** Only the declaration is eager; component and drawing load on component demand. */
export function defineLoadStackFeature(features: FeatureLoader): void {
  features.define({
    id: LOAD_STACK_FEATURE,
    label: 'Load stack',
    authorableComponents: ['LoadStack'],
    activation: ['component:LoadStack'],
    origin: 'core',
    load: () => import('./load-stack.body'),
  });
}
