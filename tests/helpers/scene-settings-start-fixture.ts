// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { scenePhysicsFixture, physicsBlock, reloadPhysics, arrayBuffer } from './scene-physics-fixture';
import { SCENE_SETTINGS_PATCH_COMMAND } from '../../src/core/hmi/scene-settings-commands';
import { SCENE_SETTINGS_PATCH_FIELDS, type SceneSettingsStartSharing } from '../../src/core/engine/rv-scene-settings-fields';
import { getSceneSettings } from '../../src/core/engine/rv-asset-reference';

export { physicsBlock as startSettingsBlock, reloadPhysics as reloadStartSettings, arrayBuffer };

/** Non-default values for every newly authored property, including structured entries. */
export const START_SHARING_VALUES = {
  StartEnabled: false, StartMode: 'commissioning', StartSimState: 'pause', StartSpeedFactor: 2,
  StartUseCamera: true, StartCameraPosition: { x: 1200, y: 3400, z: -5600 },
  StartCameraTarget: { x: -100, y: 200, z: 300 }, StartCameraProjection: 'orthographic',
  StartCameraFov: 45, StartCameraOrthoHeight: 9000, StartGroupIsolation: 'Line A',
  StartAutoFilters: [{ ComponentType: 'Drive', Hidden: true }],
  StartPanels: [{ Kind: 'hierarchy', Target: null, Open: true, X: 12, Y: 34, W: 320, H: 480, Collapsed: false }],
  StartOverlays: [{ Category: 'tooltips', Visible: false }],
  StartGroups: [{ Group: 'Line B', Visible: false }], StartRenderMode: 'simple', ShareLockMode: 'commissioning',
  ShareEditLocked: true, ShareExportLocked: true, SuppressGround: true, ViewerUi: 'Never', StartSound: 'On',
} satisfies Required<SceneSettingsStartSharing>;

export async function sceneSettingsStartFixture(components: Record<string, unknown> = {}) {
  const f = await scenePhysicsFixture(null, components);
  // Document-only harness. The Playwright lifecycle cases exercise the real host.
  Object.assign(f.viewer, {
    features: { ensure: async () => {}, isActive: () => true },
    isPluginDisabled: () => false,
    getPlugin: (id: string) => id === 'game-view' ? { isBoundTo: () => true } : undefined,
  });
  return { ...f,
    settings: () => getSceneSettings(f.viewer.currentModelRoot!),
    fields: SCENE_SETTINGS_PATCH_FIELDS,
    patch: (fields: Record<string, unknown>, origin: 'ui' | 'mcp' = 'ui') =>
      f.registry.execute(SCENE_SETTINGS_PATCH_COMMAND, { fields }, { viewer: f.viewer, origin }),
  };
}
