// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { SceneStore } from './hmi/scene/scene-store';
import type { PluginContext } from './rv-plugin-context';

/** Document consumers must follow their viewer even if another UI is current. */
export const viewerSceneStores = new WeakMap<PluginContext['events'], SceneStore>();
