// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
/** Load the native admission/byte/edit paths before the browser test clock starts.
 * Imports do not activate features or grant consent; tests still use production
 * entry points and await their real completion signals. */
await Promise.all([
  import('../../src/core/project/rv-native-grants'),
  import('../../src/core/engine/rv-native-byte-inventory'),
  import('../../src/core/engine/rv-native-byte-intake'),
  import('../../src/core/engine/rv-native-edit-intake'),
  import('../../src/core/engine/rv-native-saved-geometry'),
  import('../../src/core/engine/rv-parametric-problems'),
  import('../../src/core/engine/rv-parametric-bundle'),
  import('../../src/core/engine/rv-merge-primitives'),
  import('../../src/core/ops/rv-native-byte-replay'),
]);
export {};
