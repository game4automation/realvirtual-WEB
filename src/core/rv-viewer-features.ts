// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { FeatureLoader } from './rv-feature-loader';
import { CORE_FEATURES } from '../features/core-features.index';
import { ensureWebStartLayoutCommandsRegistered } from './hmi/web-start-layout-commands';
import { ensureMovableCommandsRegistered } from './hmi/movable-command-descriptors';
import { ensureLibrarySelectorCommandsRegistered } from './hmi/library-selector-command-descriptors';

/**
 * Declares the core features from the generated index (plan-2674 D6 = C, plan-2703): a new core
 * feature joins through its `// @feature-index core <order>` marker, without an edit here.
 * The command registrations follow the loop; `features.define` writes no command, so their
 * registry order is the same as when they ran between the declarations (plan-2703 D3).
 */
export function withCoreFeatures(features: FeatureLoader): FeatureLoader {
  for (const entry of CORE_FEATURES) {
    if (typeof entry === 'function') entry(features);
    else entry[0](features, entry[1]);
  }
  ensureLibrarySelectorCommandsRegistered();
  ensureMovableCommandsRegistered();
  ensureWebStartLayoutCommandsRegistered();
  return features;
}
