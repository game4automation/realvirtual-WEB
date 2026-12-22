// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// plan-2480: the Sign component loads on demand (plugins 9, pattern of primitive.register.ts).
// Its schema and bake capabilities are registered eagerly in rv-scene-loader.ts, so the main-model
// and the placement bake know the role before this body exists. Type-only imports - never a value
// import of the body (tier-boundary 7). `editor.placeSign` creates the component, so it activates the
// feature too (it also ensures it explicitly before use); the read-only `editor.signCatalog` touches
// no component and activates nothing.
import type { FeatureLoader } from '../core/rv-feature-loader';

export const SIGN_FEATURE = 'sign';

export function defineSignFeature(features: FeatureLoader): void {
  features.define({
    id: SIGN_FEATURE, label: 'Sign', origin: 'core',
    activation: ['component:Sign', 'command:editor.placeSign'],
    load: () => import('./sign.body'),
  });
}
