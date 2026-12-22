// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// @feature-index core 23
import type { FeatureLoader } from '../core/rv-feature-loader';

export const DES_WORKSPACE_FEATURE = 'des-workspace';

export function defineDesWorkspaceFeature(features: FeatureLoader): void {
  features.define({
    id: DES_WORKSPACE_FEATURE,
    label: 'DES workspace',
    plugin: { id: DES_WORKSPACE_FEATURE, userToggle: true },
    activation: ['mode:des'],
    origin: 'core',
    load: () => import('./des-workspace.body'),
  });
}
