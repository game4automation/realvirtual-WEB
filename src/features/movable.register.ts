// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// @feature-index core 2
import type { FeatureLoader } from '../core/rv-feature-loader';
export function defineMovableFeature(features: FeatureLoader): void {
  features.define({ id: 'movable', label: 'Move by hand', origin: 'core',
    activation: ['component:Movable', 'command:movable.move', 'command:movable.reset', 'command:movable.gizmo'],
    load: () => import('./movable.body'),
  });
}
