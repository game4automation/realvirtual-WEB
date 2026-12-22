// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import './native-intake-preload';

// The fixture loads both empty scenes and GLB families. Keep feature activation
// in the viewer, but move its downloads/transformations outside each test.
await Promise.all([
  import('../../src/features/parametric-quick-edit.body'),
  import('../../src/core/editor/rv-asset-executors'),
  import('../../src/core/hmi/scene/rv-scene-edits'),
  import('../../src/core/hmi/scene/empty-glb'),
  import('../../src/core/hmi/scene/rv-scene-out-of-tree'),
  import('../../src/core/viewer/rv-viewer-simulation-settings'),
  import('../../src/core/engine/rv-sim-clock'),
  import('../../src/core/engine/rv-sim-step-placement'),
  import('../../src/core/hmi/ConnectionModeToggle'),
  import('../../src/core/rv-scene-press-controller'),
  import('../../src/core/thumbnails/rv-thumbnail-url-store'),
]);
