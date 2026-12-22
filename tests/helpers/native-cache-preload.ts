// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import './native-intake-preload';

// ModelCache keeps these adapters lazy in production, including on a warm hit.
await Promise.all([
  import('../../src/core/engine/rv-native-cache-intake'),
  import('../../src/core/engine/rv-parametric-cache-bake'),
]);
