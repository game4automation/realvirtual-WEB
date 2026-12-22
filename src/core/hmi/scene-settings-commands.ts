// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * scene-settings-commands — registration of `scene.setFixedTimeStepHz` (plan-2330),
 * a document edit of the scene root's `SceneSettings`: one `setSceneSetting` op =
 * one history step (commands-mcp 3), macro-recorded (commands-mcp 6), its rule on its
 * argument (commands-mcp 1). Types and implementation: `scene-settings-command-impl.ts`.
 */

import { commandRegistry, type CommandRegistry } from './rv-command-registry';
import { registerFieldWriteCommand } from '../engine/rv-component-registry';
import { isPresentationField, SCENE_SETTINGS_PATCH_FIELDS } from '../engine/rv-scene-settings-fields';

import type { RVViewer } from '../rv-viewer';
import type {
  SetFixedTimeStepHzArgs, SetFixedTimeStepHzResult, SetPhysicsEnabledArgs, SetPhysicsEnabledResult,
  SetCollisionPairsArgs, SetCollisionPairsResult, SetCollisionStartToleranceArgs, SetCollisionStartToleranceResult,
} from './scene-settings-command-impl';
export type {
  SetFixedTimeStepHzArgs, SetFixedTimeStepHzResult, SetPhysicsEnabledArgs, SetPhysicsEnabledResult,
  SetCollisionPairsArgs, SetCollisionPairsResult, SetCollisionStartToleranceArgs, SetCollisionStartToleranceResult,
};

export const SET_FIXED_TIME_STEP_HZ_COMMAND = 'scene.setFixedTimeStepHz';
export const SCENE_SETTINGS_PATCH_COMMAND = 'sceneSettings.patch';
export const START_SHARING_SETTINGS_EFFECT = 'Takes effect the next time the document is opened';
export function sceneSettingsEffect(fields: readonly string[], preview = false): string {
  const live = fields.filter(isPresentationField);
  if (!live.length) return START_SHARING_SETTINGS_EFFECT;
  if (preview) return 'Presentation takes effect immediately when game view is active. Inactive edits are refused.'
    + (live.length === fields.length ? '' : ' Other settings take effect the next time the document is opened.');
  const immediate = `${live.join(', ')}: takes effect immediately`;
  return live.length === fields.length ? immediate : `${immediate}. Other settings take effect the next time the document is opened.`;
}
for (const field of SCENE_SETTINGS_PATCH_FIELDS) {
  registerFieldWriteCommand('SceneSettings', field, SCENE_SETTINGS_PATCH_COMMAND);
}
export const SET_PHYSICS_ENABLED_COMMAND = 'scene.setPhysicsEnabled';
export const PHYSICS_ENABLED_EFFECT = 'Takes effect when the model is loaded again';
export const SET_COLLISION_PAIRS_COMMAND = 'scene.setCollisionPairs';
export const SET_COLLISION_START_TOLERANCE_COMMAND = 'scene.setCollisionStartTolerance';
export const COLLISION_SETTINGS_EFFECT = 'Takes effect on reload or simulation reset';
export const COLLISION_AUTOMATIC_UNAVAILABLE = 'Automatic collision pairs unavailable (commercial)';

/** Declaration only: authoring never activates the feature or installs a provider. */
export function collisionDerivationDeclared(viewer: Pick<RVViewer, 'features'> | null | undefined): boolean {
  return viewer?.features?.isDeclared?.('collision-derive') ?? false;
}

// The step is written only through the command: the scene root is no glTF node, a
// generic field op could not persist it (component.setFields names the command).
registerFieldWriteCommand('SceneSettings', 'fixedTimeStepHz', SET_FIXED_TIME_STEP_HZ_COMMAND);
registerFieldWriteCommand('SceneSettings', 'physicsEnabled', SET_PHYSICS_ENABLED_COMMAND);
registerFieldWriteCommand('SceneSettings', 'gridSizeMm', 'planner.setGridSize');
registerFieldWriteCommand('SceneSettings', 'collisionPairs', SET_COLLISION_PAIRS_COMMAND);
registerFieldWriteCommand('SceneSettings', 'collisionStartToleranceMm', SET_COLLISION_START_TOLERANCE_COMMAND);
registerFieldWriteCommand('SceneSettings', 'collisionStartToleranceDeg', SET_COLLISION_START_TOLERANCE_COMMAND);

const registered = new WeakSet<CommandRegistry>();

/** Idempotent registration of the scene-settings commands. */
export function ensureSceneSettingsCommandsRegistered(registry: CommandRegistry = commandRegistry): void {
  if (registered.has(registry)) return;
  registered.add(registry);
  registry.register({
    id: SCENE_SETTINGS_PATCH_COMMAND,
    label: 'Set model start and sharing options', undoLabel: 'Set model start and sharing options',
    readOnly: false, macro: true, toolClass: 'edit', scope: 'none',
    available: true, unavailableReason: 'Scene settings unavailable',
    argsSchema: { fields: 'object' },
    impl: () => import('./scene-settings-command-impl').then(m => m.patchSceneSettings),
  });
  registry.register<SetFixedTimeStepHzArgs, SetFixedTimeStepHzResult>({
    id: SET_FIXED_TIME_STEP_HZ_COMMAND,
    label: (a) => (typeof a?.hz === 'number' ? `Simulation step ${a.hz} Hz` : 'Set simulation step'),
    undoLabel: (a) => `Set simulation step to ${a?.hz} Hz`,
    readOnly: false, macro: true, toolClass: 'edit', scope: 'none',
    available: true, unavailableReason: 'Scene settings unavailable',
    argsSchema: { hz: 'number' },
    impl: () => import('./scene-settings-command-impl').then((m) => m.setFixedTimeStepHz),
  });
  registry.register<SetPhysicsEnabledArgs, SetPhysicsEnabledResult>({
    id: SET_PHYSICS_ENABLED_COMMAND,
    label: 'Set model physics', undoLabel: 'Set model physics',
    readOnly: false, macro: true, toolClass: 'edit', scope: 'none',
    available: true, unavailableReason: 'Scene settings unavailable',
    // Null is accepted by the implementation as removal, never as a fallback.
    argsSchema: { value: 'boolean' },
    impl: () => import('./scene-settings-command-impl').then(m => m.setPhysicsEnabled),
  });
  registry.register<SetCollisionPairsArgs, SetCollisionPairsResult>({
    id: SET_COLLISION_PAIRS_COMMAND,
    label: 'Set collision pairs', undoLabel: 'Set collision pairs',
    readOnly: false, macro: true, toolClass: 'edit', scope: 'none',
    available: true, unavailableReason: 'Scene settings unavailable',
    argsSchema: { value: 'string' },
    impl: () => import('./scene-settings-command-impl').then(m => m.setCollisionPairs),
  });
  registry.register<SetCollisionStartToleranceArgs, SetCollisionStartToleranceResult>({
    id: SET_COLLISION_START_TOLERANCE_COMMAND,
    label: 'Set collision start tolerance', undoLabel: 'Set collision start tolerance',
    readOnly: false, macro: true, toolClass: 'edit', scope: 'none',
    available: true, unavailableReason: 'Scene settings unavailable',
    argsSchema: { mm: 'number', deg: 'number' },
    impl: () => import('./scene-settings-command-impl').then(m => m.setCollisionStartTolerance),
  });
}
