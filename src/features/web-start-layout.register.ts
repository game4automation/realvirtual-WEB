// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// @feature-index core 8
import { registerFieldTypeTrigger } from '../core/engine/rv-component-types';
import type { FeatureLoader } from '../core/rv-feature-loader';
export function defineWebStartLayoutFeature(features: FeatureLoader): void {
  registerFieldTypeTrigger('SceneSettings', 'StartEnabled', 'WebStartLayout', v => v === true, { mainRootOnly: true });
  features.define({
    id: 'web-start-layout', label: 'Document start layout', origin: 'core',
    activation: ['component:WebStartLayout'],
    load: () => import('./web-start-layout.body'),
  });
}
