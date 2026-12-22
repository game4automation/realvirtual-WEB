// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// @feature-index core 14
// plan-2333: the DriveTextureScrolling runtime loads on demand (plugins 9, pattern of
// signal-connector.register.ts). Its schema and bake capabilities are registered
// eagerly in rv-scene-loader.ts, so the main-model and the placement bake know the
// role before this body exists. Type-only imports - never a value import of the body
// (tier-boundary 7).
import type { FeatureLoader } from '../core/rv-feature-loader';

export const DRIVE_TEXTURE_SCROLLING_FEATURE = 'drive-texture-scrolling';

export function defineDriveTextureScrollingFeature(features: FeatureLoader): void {
  features.define({
    id: DRIVE_TEXTURE_SCROLLING_FEATURE,
    label: 'Drive texture scrolling',
    activation: ['component:DriveTextureScrolling'],
    origin: 'core',
    load: () => import('./drive-texture-scrolling.body'),
  });
}
