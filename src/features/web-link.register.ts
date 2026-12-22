// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// @feature-index core 11 origin=core
import type { FeatureDefinition, FeatureLoader } from '../core/rv-feature-loader';

export const WEB_LINK_FEATURE = 'web-link';

export function defineWebLinkFeature(features: FeatureLoader, origin: FeatureDefinition['origin'] = 'community'): void {
  features.define({
    id: WEB_LINK_FEATURE,
    label: 'Web links',
    authorableComponents: ['WebLink'],
    activation: ['component:WebLink'],
    origin,
    load: () => import('./web-link.body'),
  });
}
