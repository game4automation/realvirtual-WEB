// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// @feature-index core 26
// plan-792: the environment scene builder (a baked hall around the model) loads on demand
// (plugins 10) — when `VisualSettings.environment` names an environment, see
// `syncEnvironmentScene` in rv-viewer-visual-settings.ts. Type-only imports, never a value
// import of the body (tier-boundary 7).
import type { FeatureLoader } from '../core/rv-feature-loader';

export function defineEnvironmentSceneFeature(features: FeatureLoader): void {
  features.define({
    id: 'environment-scene',
    label: 'Environment',
    activation: ['command:view.environment'],
    origin: 'core',
    load: () => import('./environment-scene.body'),
  });
}
