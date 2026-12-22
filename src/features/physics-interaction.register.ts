// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// @feature-index core 27
import type { FeatureLoader } from '../core/rv-feature-loader';

export function definePhysicsInteractionFeature(features: FeatureLoader): void {
  features.define({ id: 'physics-interaction', label: 'Physics Interaction', origin: 'core', gate: 'physics.interaction',
    activation: ["component:Kicker","component:ResetZone"], authorableComponents: ["Kicker","ResetZone"],
    load: () => import('./physics-interaction.body') });
}
