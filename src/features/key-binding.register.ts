// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// @feature-index core 28
import type { FeatureLoader } from '../core/rv-feature-loader';

export function defineKeyBindingFeature(features: FeatureLoader): void {
  features.define({ id: 'key-binding', label: 'Key binding', origin: 'core', gate: 'input.keyBinding',
    activation: ["component:KeyBinding"], authorableComponents: ["KeyBinding"],
    load: () => import('./key-binding.body') });
}
