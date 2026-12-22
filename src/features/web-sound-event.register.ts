// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// @feature-index core 10 origin=core
import type { FeatureDefinition, FeatureLoader } from '../core/rv-feature-loader';

export const WEB_SOUND_EVENT_FEATURE = 'web-sound-event';

/** Community feature; withCoreFeatures declares it with the viewer's core origin. */
export function defineWebSoundEventFeature(features: FeatureLoader, origin: FeatureDefinition['origin'] = 'community'): void {
  features.define({
    id: WEB_SOUND_EVENT_FEATURE,
    label: 'Signal event sounds',
    authorableComponents: ['WebSoundEvent'],
    activation: ['component:WebSoundEvent'],
    origin,
    load: () => import('./web-sound-event.body'),
  });
}
