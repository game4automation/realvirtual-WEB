// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// @feature-index core 5
import type { FeatureLoader } from '../core/rv-feature-loader';

export function defineMultiuserFeature(features: FeatureLoader): void {
  features.define({
    id: 'multiuser', label: 'Multiuser', origin: 'core',
    activation: ['command:multiuser.join', 'command:multiuser.panel', 'command:multiuser.link'],
    load: () => import('./multiuser.body'),
  });
}
