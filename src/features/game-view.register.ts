// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// @feature-index core 29
import type { FeatureLoader } from '../core/rv-feature-loader';

export function defineGameViewFeature(features: FeatureLoader): void {
  features.define({
    id: 'game-view', label: 'Document presentation', origin: 'core', gate: 'hmi.gameView',
    activation: ['component:SceneSettings'],
    load: () => import('./game-view.body'),
  });
}
