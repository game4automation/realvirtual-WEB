// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// @feature-index core 1
import type { FeatureLoader } from '../core/rv-feature-loader';
import { isReleased } from '../core/rv-release-gate';
export function defineLibrarySelectorFeature(features: FeatureLoader): void {
  if (!isReleased('library.selector')) return;
  features.define({ id: 'library-selector', label: 'Library selector', origin: 'core',
    activation: ['component:LibrarySelector', 'command:librarySelector.options', 'command:librarySelector.open'],
    authorableComponents: ['LibrarySelector'],
    load: () => import('./library-selector.body') });
}
