// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { onTestFinished } from 'vitest';
import { PerspectiveCamera, Vector3 } from 'three';
import { scenePhysicsFixture } from './scene-physics-fixture';
import { commandRegistry } from '../../src/core/hmi/rv-command-registry';
import { ensureSceneSettingsCommandsRegistered } from '../../src/core/hmi/scene-settings-commands';
import { ensureWebStartLayoutCommandsRegistered } from '../../src/core/hmi/web-start-layout-commands';
import { ensureCameraCommandsRegistered } from '../../src/core/hmi/camera-commands';
import { getActiveEditTarget, setActiveEditTarget, type EditTarget } from '../../src/core/hmi/rv-edit-target';
import { defaultSceneExtras, parseGlbChunks } from '../../src/core/persistence/rv-glb-chunks';

export function startComponents(bytes: ArrayBuffer | Uint8Array): Record<string, unknown> {
  return defaultSceneExtras(parseGlbChunks(bytes).json)?.realvirtual as Record<string, unknown>;
}

export async function startCoexistenceFixture(components: Record<string, unknown>) {
  const f = await scenePhysicsFixture(null, components);
  const previous = getActiveEditTarget();
  setActiveEditTarget({ available: true, persistsTo: 'scene' } as EditTarget);
  onTestFinished(() => setActiveEditTarget(previous));
  const camera = new PerspectiveCamera(55, 1, 0.1, 100);
  camera.position.set(1.2, 2.4, 3.6);
  Object.assign(f.viewer, { camera, controls: { target: new Vector3(0.1, 0.2, 0.3) },
    projection: 'perspective', fov: 55, documentOpenId: 1, features: { ensure: async () => {} }, markRenderDirty() {} });
  ensureSceneSettingsCommandsRegistered(); ensureWebStartLayoutCommandsRegistered(); ensureCameraCommandsRegistered();
  return { ...f, root: f.viewer.currentModelRoot!,
    command: (id: string, args: unknown = {}, origin: 'ui' | 'mcp' = 'ui') =>
      commandRegistry.execute(id, args, { viewer: f.viewer, origin }),
  };
}
